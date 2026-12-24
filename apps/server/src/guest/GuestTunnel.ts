import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer.layer requires a server factory for a dedicated loopback port.
import * as NodeHttp from "node:http";
import type { GuestShareId } from "@t3tools/contracts/baseSchemas";
import { GUEST_SHARE_PARAM, GuestShareCreateError } from "@t3tools/contracts/guestShare";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Response from "effect/http/HttpServerResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { ServerConfig, resolveStaticDir } from "../config.ts";
import { GuestShareService, GuestIngress, GuestTunnelProvider } from "./GuestShareService.ts";
import * as Guest from "./http.ts";
import { layerGuestStatic } from "../http.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { allowsConnect } from "../policy/managedLimits.ts";
import { joinPage } from "./guestTunnelPage.ts";

class GuestTunnelError extends Schema.TaggedError<
  GuestTunnelError,
  { readonly brand: unique symbol }
>()("GuestTunnelError", { message: Schema.String }) {}
const tunnelError = (message: string) => new GuestTunnelError({ message });

const isShareError = Schema.is(GuestShareCreateError);
const decodeUser = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      provider: Schema.String,
      tenantId: Schema.String.check(Schema.isUUID()),
    }),
  ),
);
const decodeDefault = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ tunnel: Schema.Struct({ tunnelId: Schema.String }) })),
);

// The CLI can assign a random DNS alias. Only the readiness line identifies the named tunnel.
export function guestTunnelReadiness(id: string, port: number) {
  let browser: URL | undefined;
  return (line: string) => {
    const output = line.trim();
    if (
      output.startsWith("Connect via browser:") ||
      output.startsWith(`Hosting port ${port} at `)
    ) {
      // Older CLIs print the explicit-port URL before the browser URL on the same line.
      for (const candidate of output.match(/https:\/\/[^\s,]+/gi) ?? []) {
        const url = URL.parse(candidate);
        if (
          url &&
          !url.port &&
          !url.username &&
          !url.password &&
          /^[a-z0-9-]+-\d+\.[a-z0-9-]+\.devtunnels\.ms$/.test(url.hostname) &&
          url.hostname.split(".")[0]?.endsWith(`-${port}`)
        ) {
          browser = url;
          break;
        }
      }
    }
    if (!browser) return undefined;
    const ready = "Ready to accept connections for tunnel: " + id;
    const cluster = browser.hostname.split(".")[1];
    return output === ready || output === `${ready}.${cluster}` ? browser.origin : undefined;
  };
}

export const tunnelOrigin = Effect.fn("GuestTunnel.tunnel")(function* (port: number) {
  const binary = yield* Config.String("T3CODE_DEVTUNNEL_PATH").pipe(
    Config.withDefault("devtunnel"),
  );
  const runner = yield* ProcessRunner.ProcessRunner;
  const run = (args: string[]) =>
    runner.run({ command: binary, args, timeout: "30 seconds", maxOutputBytes: 65536 });
  const checked = Effect.fn(function* (args: string[]) {
    const result = yield* run(args);
    if (result.code !== 0) return yield* tunnelError("Dev Tunnels failed: " + args[0]);
    return result.stdout;
  });
  const user = yield* decodeUser(yield* checked(["user", "show", "--json"]));
  if (
    user.provider !== "microsoft" ||
    user.tenantId.toLowerCase() === "9188040d-6c67-4c5b-b112-36a304b66dad"
  ) {
    return yield* new GuestShareCreateError({ reason: "work_account" });
  }
  const random = yield* SecureRandom.SecureRandom;
  const id = "t3guest" + (yield* random.uuidV4()).replaceAll("-", "").slice(0, 18);
  const current = yield* run(["show", "--json"]);
  const previous =
    current.code === 0 ? (yield* decodeDefault(current.stdout)).tunnel.tunnelId : undefined;
  yield* Effect.acquireRelease(checked(["create", id, "--expiration", "24h"]), () =>
    checked(["delete", id, "--force"]).pipe(
      Effect.catch(() => Effect.logWarning("Guest tunnel deletion failed", { id })),
    ),
  );
  if (previous) yield* checked(["set", previous]);
  yield* checked(["port", "create", id, "-p", String(port), "--protocol", "http"]);
  yield* checked([
    "access",
    "create",
    id,
    "--tenant",
    "--scopes",
    "connect",
    "--expiration",
    "24h",
  ]);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(binary, ["host", id], {
      stdin: "ignore",
      stderr: "inherit",
      stdout: "pipe",
    }),
  );
  const ready = yield* Deferred.make<string>();
  const readOrigin = guestTunnelReadiness(id, port);
  yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) =>
      Effect.gen(function* () {
        const reported = readOrigin(line);
        if (reported) yield* Deferred.succeed(ready, reported);
      }),
    ),
    Effect.forkScoped,
  );
  const origin = yield* Effect.raceFirst(
    Deferred.await(ready),
    child.exitCode.pipe(
      Effect.andThen(Effect.fail(tunnelError("Tunnel closed before it was ready."))),
    ),
  ).pipe(Effect.timeout("45 seconds"));
  return { origin, stopped: child.exitCode };
});

export const makeApproval = Effect.fn("GuestTunnel.approval")(function* (
  invite: string,
  ticket: string,
  code: string,
) {
  const state = yield* Ref.make<"open" | "waiting" | "approved" | "spent" | "closed">("open");
  return {
    request: (value: string | undefined) =>
      Ref.modify(state, (s) =>
        value === invite && s === "open" ? [true, "waiting" as const] : [false, s],
      ),
    approve: (value: string) =>
      Ref.modify(state, (s) =>
        value === code && s === "waiting" ? [true, "approved" as const] : [false, s],
      ),
    claim: (value: string | undefined) =>
      Ref.getAndUpdate(state, (s) => (value === ticket && s === "approved" ? "spent" : s)).pipe(
        Effect.map((s) => (value === ticket ? s : "closed")),
      ),
    close: Ref.set(state, "closed"),
  };
});

export const guestRoutes = Effect.fn("GuestTunnel.guestRoutes")(function* (
  shareId: GuestShareId,
  credential: string,
  tenant: boolean,
  onRequest: Effect.Effect<void> = Effect.void,
) {
  const random = yield* SecureRandom.SecureRandom;
  const invite = yield* random.uuidV4();
  const ticket = yield* random.uuidV4();
  const code = (yield* random.uuidV4()).slice(0, 8).toUpperCase();
  const gate = yield* makeApproval(invite, ticket, code);
  const headers = {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
  };
  const refused = Response.empty({ status: 403, headers });
  const routes = Layer.mergeAll(
    Guest.sessionRoutes,
    layerGuestStatic,
    HttpRouter.add(
      "GET",
      "/join",
      Response.text(joinPage(tenant), { contentType: "text/html", headers }),
    ),
    HttpRouter.add(
      "POST",
      "/request",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (!(yield* gate.request(request.headers["x-guest-invite"]))) return refused;

        yield* onRequest;
        return Response.jsonUnsafe({ ticket, code }, { headers });
      }),
    ),
    HttpRouter.add(
      "POST",
      "/claim",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const previous = yield* gate.claim(request.headers["x-guest-ticket"]);
        if (previous === "waiting") return Response.empty({ status: 202, headers });
        if (previous !== "approved") return refused;
        const response = yield* Guest.redeemGuest({
          credential,
          name: "Guest",
        });
        return Response.setHeader(
          response,
          "x-guest-path",
          "/guest?" + GUEST_SHARE_PARAM + "=" + shareId,
        );
      }),
    ),
  );

  yield* Effect.addFinalizer(() => gate.close);
  return { routes, invite, gate };
});

// HttpRouter.serve normally inherits the caller's memoized router. Sharing that router
// mounts the main server on the tunnel and the approval endpoints on the main server.
export const serveGuestRoutes = Effect.fn("GuestTunnel.serveGuestRoutes")(function* (
  routes: Effect.Success<ReturnType<typeof guestRoutes>>["routes"],
) {
  yield* Layer.buildWithMemoMap(
    HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }),
    yield* Layer.makeMemoMap,
    yield* Effect.scope,
  );
});

const start = Effect.fn("GuestTunnel.start")(function* (
  service: GuestShareService["Service"],
  shareId: GuestShareId,
  credential: string,
) {
  if (!allowsConnect(yield* ManagedPolicy.ManagedPolicy))
    return yield* new GuestShareCreateError({ reason: "disabled" });
  const config = yield* ServerConfig;
  const staticDir = config.staticDir ?? (yield* resolveStaticDir());
  if (!staticDir) return yield* tunnelError("Missing web assets");
  const serverContext = yield* Layer.build(
    NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
  );
  const server = Context.get(serverContext, HttpServer.HttpServer);
  if (server.address._tag !== "InetAddressV4") return yield* tunnelError("Expected loopback TCP");
  const tunnel = yield* tunnelOrigin(server.address.port);
  const { routes, invite, gate } = yield* guestRoutes(shareId, credential, true);
  yield* serveGuestRoutes(routes).pipe(
    Effect.provideService(GuestShareService, service),
    Effect.provideService(GuestIngress, shareId),
    Effect.provideService(ServerConfig, { ...config, staticDir, devUrl: undefined }),
    Effect.provide(serverContext),
  );
  return {
    host: new URL(tunnel.origin).hostname,
    url: tunnel.origin + "/join#" + invite,
    approve: gate.approve,
    stopped: Effect.ignore(tunnel.stopped),
  };
});

export const layer = Layer.effect(
  GuestTunnelProvider,
  Effect.gen(function* () {
    const deps = (yield* Effect.context<
      | ServerConfig
      | ManagedPolicy.ManagedPolicy
      | ProcessRunner.ProcessRunner
      | ChildProcessSpawner.ChildProcessSpawner
      | Digest.Digest
      | SecureRandom.SecureRandom
      | FileSystem.FileSystem
      | Path.Path
    >()).pipe(
      Context.pick(
        ServerConfig,
        ManagedPolicy.ManagedPolicy,
        ProcessRunner.ProcessRunner,
        ChildProcessSpawner.ChildProcessSpawner,
        Digest.Digest,
        SecureRandom.SecureRandom,
        FileSystem.FileSystem,
        Path.Path,
      ),
    );
    return GuestTunnelProvider.of({
      start: Effect.fn("GuestTunnelProvider.start")((service, id, credential) =>
        start(service, id, credential).pipe(
          Effect.provide(deps),
          Effect.mapError((error) =>
            isShareError(error) ? error : new GuestShareCreateError({ reason: "tunnel_failed" }),
          ),
        ),
      ),
    });
  }),
).pipe(Layer.provide(Layer.merge(ProcessRunner.layer, ManagedPolicy.layer)));
