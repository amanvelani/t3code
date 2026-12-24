import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as VscodeTunnel from "./VscodeTunnel.ts";

const name = "d3-test-tunnel";
const requestId = "f41bad2f-961b-49bb-97f3-893cdc96da72";
const session = { sessionId: AuthSessionId.make("test-session"), invalidated: Effect.never };

const makeHost = (initial: "managed" | "external") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "vscode-tunnel-test-" });
    const root = path.join(home, ".d3-vscode-tunnel");
    const directory = path.join(root, "cli");
    const commandPath = path.join(home, "code-tunnel");
    const unit = "code-tunnel.service";
    const managedUnit = path.join(directory, unit);
    const externalUnit = path.join(home, unit);
    yield* fs.makeDirectory(directory, { recursive: true });
    yield* fs.writeFileString(path.join(root, "name"), name);
    yield* fs.writeFile(commandPath, Uint8Array.of(0x7f, 0x45, 0x4c, 0x46));
    yield* fs.chmod(commandPath, 0o700);
    yield* fs.writeFileString(managedUnit, "");
    yield* fs.writeFileString(externalUnit, "");

    const loginReady = yield* Deferred.make<void>();
    const finishLogin = yield* Deferred.make<void>();
    const settled = yield* Deferred.make<Exit.Exit<unknown, unknown>>();
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        if (options.name !== "VscodeTunnel.setup") return span;
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          Deferred.doneUnsafe(settled, Effect.succeed(exit));
        };
        return span;
      },
    });

    let registration: "managed" | "external" | "none" = initial;
    const commands: string[][] = [];
    const spawner = ChildProcessSpawner.make(
      Effect.fnUntraced(function* (command) {
        if (command._tag !== "StandardCommand" || command.command !== commandPath) {
          return yield* Effect.die("Unexpected tunnel executable");
        }
        const scoped = command.args[1] === "--cli-data-dir";
        if (scoped) expect(command.args[2]).toBe(directory);
        const args = command.args.slice(scoped ? 3 : 1).map(String);
        const operation = args.join(" ");
        let stdout: Stream.Stream<string> = Stream.empty;
        let exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
        if (operation === "status") {
          const connected = registration === (scoped ? "managed" : "external");
          stdout = Stream.make(
            JSON.stringify({
              service_installed: registration !== "none",
              tunnel: connected
                ? { name: scoped ? name : "external-tunnel", tunnel: "Connected" }
                : null,
            }),
          );
        } else {
          expect(scoped).toBe(true);
          commands.push([...args]);
          if (operation === "user show") {
            stdout = Stream.make("logged in with provider github\n");
          } else if (operation === "user login --provider github") {
            expect(command.options.env?.VSCODE_CLI_USE_FILE_KEYCHAIN).toBe("1");
            stdout = Stream.concat(
              Stream.make("To grant access, use code ABCD-EFGH\n"),
              Stream.fromEffect(Deferred.succeed(loginReady, undefined)).pipe(Stream.drain),
            );
            exitCode = Deferred.await(finishLogin).pipe(Effect.andThen(exitCode));
          } else if (operation === "service uninstall") {
            expect(registration).toBe("managed");
            registration = "none";
          } else if (operation === `service install --accept-server-license-terms --name ${name}`) {
            expect(registration).toBe("none");
            registration = "managed";
          } else {
            return yield* Effect.die("Unexpected tunnel operation");
          }
        }
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode,
          exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: stdout.pipe(Stream.encodeText),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ command }) =>
        Effect.sync(() => {
          expect(command).toBe("systemctl");
          return {
            stdout:
              registration === "none"
                ? "LoadState=not-found\nFragmentPath=\nDropInPaths=\n"
                : `LoadState=loaded\nFragmentPath=${registration === "managed" ? managedUnit : externalUnit}\nDropInPaths=\n`,
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }),
    });

    const context = yield* Layer.build(
      VscodeTunnel.layer.pipe(Layer.provide(ManagedPolicy.layerTest())),
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, { PATH: home }),
      Effect.withTracer(tracer),
    );
    const service = yield* Effect.service(VscodeTunnel.VscodeTunnel).pipe(Effect.provide(context));
    return {
      commands,
      loginReady: Effect.raceFirst(
        Deferred.await(loginReady).pipe(Effect.as(true)),
        Deferred.await(settled).pipe(Effect.as(false)),
      ),
      finishLogin: Deferred.succeed(finishLogin, undefined),
      settled: Deferred.await(settled),
      replaceRegistration: (replacement: "external" | "none") => {
        registration = replacement;
      },
      start: (action: "setup" | "repair") =>
        service.run(session, { action, requestId }).pipe(Effect.withTracer(tracer)),
      poll: service.run(session, { action: "poll", requestId }),
    };
  });

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

describe("VS Code tunnel repair", () => {
  it.effect("signs in again before reinstalling the connected D3 service", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* makeHost("managed");
        yield* host.start("repair");
        expect(yield* host.loginReady).toBe(true);
        expect(yield* host.poll).toMatchObject({
          status: "login",
          provider: "github",
          code: "ABCD-EFGH",
        });
        expect(host.commands).toEqual([
          ["user", "show"],
          ["user", "login", "--provider", "github"],
        ]);
        yield* host.finishLogin;
        expect(yield* host.settled).toEqual(
          Exit.succeed({ status: "connected", name, serviceInstalled: true, managed: true }),
        );
        expect(host.commands.slice(2)).toEqual([
          ["service", "uninstall"],
          ["service", "install", "--accept-server-license-terms", "--name", name],
        ]);
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.effect("leaves a connected D3 service alone during ordinary setup", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* makeHost("managed");
        yield* host.start("setup");
        expect(yield* host.settled).toEqual(
          Exit.succeed({ status: "connected", name, serviceInstalled: true, managed: true }),
        );
        expect(host.commands).toEqual([]);
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.effect("leaves a connected external service alone during repair", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* makeHost("external");
        yield* host.start("repair");
        expect(yield* host.settled).toMatchObject({
          value: { status: "failed", name: "external-tunnel", managed: false },
        });
        expect(host.commands).toEqual([]);
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.effect("drops the repair if ownership is lost during device login", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* makeHost("managed");
        yield* host.start("repair");
        expect(yield* host.loginReady).toBe(true);
        host.replaceRegistration("none");
        yield* host.finishLogin;
        expect(yield* host.settled).toMatchObject({
          value: { status: "failed", managed: false },
        });
        expect(host.commands).toEqual([
          ["user", "show"],
          ["user", "login", "--provider", "github"],
        ]);
      }),
    ).pipe(Effect.provide(testLayer)),
  );
});
