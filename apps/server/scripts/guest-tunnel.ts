import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Terminal from "effect/Terminal";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import { ServerConfig, resolveStaticDir } from "../src/config.ts";
import { instanceId, makeLayerTest } from "../src/guest/GuestShareService.testkit.ts";
import { GuestShareService } from "../src/guest/GuestShareService.ts";

import { OrchestratorV2 } from "../src/orchestration-v2/Orchestrator.ts";
import * as ProcessRunner from "../src/processRunner.ts";

import { guestRoutes, tunnelOrigin } from "../src/guest/GuestTunnel.ts";

class DemoError extends Schema.TaggedError<DemoError, { readonly brand: unique symbol }>()(
  "DemoError",
  { message: Schema.String },
) {}
const demoError = (message: string) => new DemoError({ message });

const runDemo = Effect.fn("GuestDemo.run")(function* (
  tenant: boolean,
  hostname: Ref.Ref<string | null>,
) {
  const terminal = yield* Terminal.Terminal;
  const server = yield* HttpServer.HttpServer;
  if (server.address._tag !== "InetAddressV4") return yield* demoError("Expected TCP");
  const port = server.address.port;
  const staticDir = yield* resolveStaticDir();
  if (!staticDir) return yield* demoError("Build apps/web first.");
  const tunnel = tenant
    ? yield* tunnelOrigin(port)
    : { origin: "http://localhost:" + port, stopped: Effect.never };
  yield* Ref.set(hostname, new URL(tunnel.origin).hostname);
  const orchestrator = yield* OrchestratorV2;
  const shares = yield* GuestShareService;
  const threadId = ThreadId.make("thread:guest-demo");
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-demo"),
    threadId,
    projectId: ProjectId.make("project:demo"),
    title: "Review the rollout plan",
    modelSelection: { instanceId, model: "gpt-5.1-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("demo-message"),
    threadId,
    messageId: MessageId.make("message:demo"),
    text: "Can you review the staging rollout before we release on Friday?",
    attachments: [],
    dispatchMode: { type: "defer_start" },
    createdBy: "user",
    creationSource: "web",
  });
  const share = yield* shares.create({ threadId });
  const { routes, gate, invite } = yield* guestRoutes(
    share.share.id,
    new URL(share.url).hash.slice(1),
    tenant,
    Console.log(
      "A guest requested access. Verify their code privately and enter it here, or type deny.",
    ),
  );
  yield* Layer.build(
    HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }),
  ).pipe(Effect.provideService(ServerConfig, { ...(yield* ServerConfig), staticDir }));
  yield* Console.log(
    tenant ? "Organization only" : "Local demo • Microsoft sign-in skipped",
    tunnel.origin + "/join#" + invite,
  );
  const control = Effect.gen(function* () {
    while (true) {
      const input = (yield* terminal.readLine).trim().toUpperCase();
      if (input === "DENY" || input === "STOP") break;
      if (yield* gate.approve(input)) {
        yield* Console.log("Approved. The guest can continue. Type stop to revoke.");
      } else yield* Console.log("No matching request. Type stop to revoke.");
    }
  });
  yield* Effect.raceFirst(control, tunnel.stopped).pipe(Effect.timeoutOption("1 hour"));
  yield* gate.close;
  yield* orchestrator.dispatch({
    type: "thread.guest-share.close",
    threadId,
    commandId: CommandId.make("stop-demo"),
  });
  yield* Console.log("Sharing stopped.");
});
const command = Command.make(
  "guest-tunnel",
  { tenant: Flag.Boolean("tenant").pipe(Flag.withDefault(false)) },
  ({ tenant }) =>
    Effect.gen(function* () {
      const hostname = yield* Ref.make<string | null>(null);
      return yield* runDemo(tenant, hostname).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            makeLayerTest(Ref.get(hostname)),
            NodeHttpServer.layerTest,
            ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      );
    }),
);
if (import.meta.main)
  Command.run(command, { version: "0.1.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
