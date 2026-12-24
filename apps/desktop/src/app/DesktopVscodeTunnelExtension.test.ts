import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { checkVscodeTunnelExtension } from "./DesktopVscodeTunnelExtension.ts";

const fixture = Effect.fnUntraced(function* (
  platform: NodeJS.Platform,
  output: (args: ChildProcess.StandardCommand["args"]) => string | null,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs
    .makeTempDirectoryScoped({ prefix: "t3-vscode-tunnel-" })
    .pipe(Effect.flatMap(fs.realPath));
  const root = path.join(home, "Programs", "Microsoft VS Code Insiders");
  const macCommand = path.join(
    home,
    "Applications",
    "Visual Studio Code.app",
    "Contents",
    "Resources",
    "app",
    "bin",
    "code",
  );
  const windowsCommand = path.join(root, "Code - Insiders.exe");
  const windowsCli = path.join(root, "resources", "app", "out", "cli.js");
  const files =
    platform === "win32"
      ? [path.join(root, "bin", "code-insiders.cmd"), windowsCommand, windowsCli]
      : platform === "darwin"
        ? [macCommand]
        : [];
  for (const file of files) {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, "");
    yield* fs.chmod(file, 0o755);
  }

  const commands: ChildProcess.StandardCommand[] = [];
  const started = yield* Deferred.make<void>();
  const spawner = ChildProcessSpawner.make(
    Effect.fnUntraced(function* (command) {
      if (command._tag !== "StandardCommand") throw new Error("Unexpected CLI pipeline");
      commands.push(command);
      yield* Deferred.succeed(started, undefined);
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.suspend(() => {
          const value = output(command.args);
          return value === null ? Stream.never : Stream.make(new TextEncoder().encode(value));
        }),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );

  const run = (install: boolean) =>
    checkVscodeTunnelExtension({
      editor: platform === "win32" ? "vscode-insiders" : "vscode",
      install,
    }).pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.Environment, {
        HOME: home,
        LOCALAPPDATA: home,
        PATH: path.join(home, "empty"),
        VSCODE_IPC_HOOK_CLI: "remote-session",
      }),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

  return { run, commands, started, macCommand, windowsCommand, windowsCli };
});

describe("DesktopVscodeTunnelExtension", () => {
  it.effect("finds the macOS app without a PATH shim and probes a local extension list", () =>
    Effect.gen(function* () {
      const { run, macCommand, commands } = yield* fixture(
        "darwin",
        () => "ms-vscode.remote-server-preview\n",
      );
      assert.equal(yield* run(false), "missing-extension");
      assert.deepEqual(
        commands.map(({ command, args }) => [command, args]),
        [[macCommand, ["--list-extensions"]]],
      );
      assert.isUndefined(commands[0]?.options.env?.VSCODE_IPC_HOOK_CLI);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("installs only Remote Tunnels through the Windows Insiders CLI and verifies it", () =>
    Effect.gen(function* () {
      let listings = 0;
      const { run, windowsCommand, windowsCli, commands } = yield* fixture("win32", (args) =>
        args.includes("--list-extensions") && ++listings > 1 ? "MS-VSCODE.REMOTE-SERVER\r\n" : "",
      );

      assert.equal(yield* run(true), "ready");
      assert.deepEqual(
        commands.map(({ args }) => args),
        [
          [windowsCli, "--list-extensions"],
          [windowsCli, "--install-extension", "ms-vscode.remote-server"],
          [windowsCli, "--list-extensions"],
        ],
      );
      for (const command of commands) {
        assert.equal(command.command, windowsCommand);
        assert.isUndefined(command.options.shell);
        assert.equal(command.options.env?.ELECTRON_RUN_AS_NODE, "1");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports failure if the CLI succeeds but the extension remains absent", () =>
    Effect.gen(function* () {
      const { run } = yield* fixture("darwin", () => "");
      assert.equal(yield* run(true), "failed");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a missing editor without spawning a command", () =>
    Effect.gen(function* () {
      const { run, commands } = yield* fixture("freebsd", () => "");
      assert.equal(yield* run(true), "missing-editor");
      assert.lengthOf(commands, 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports failure when the extension list stops responding", () =>
    Effect.gen(function* () {
      const { run, started, commands } = yield* fixture("darwin", () => null);
      const probe = yield* run(false).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("5 seconds");
      assert.equal(yield* Fiber.join(probe), "failed");
      assert.lengthOf(commands, 1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
