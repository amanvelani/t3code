import { EDITORS } from "@t3tools/contracts/editor";
import {
  type DesktopVscodeTunnelExtensionInput,
  type DesktopVscodeTunnelExtensionResult,
} from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveEditorCommand } from "@t3tools/shared/editor";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const REMOTE_TUNNELS_EXTENSION = "ms-vscode.remote-server";
const MAX_EXTENSION_LIST_LENGTH = 256 * 1024;
const EDITOR_INSTALLS = {
  vscode: Semaphore.makeUnsafe(1),
  "vscode-insiders": Semaphore.makeUnsafe(1),
};

const resolveLocalCli = Effect.fn("DesktopVscodeTunnelExtension.resolveLocalCli")(function* (
  editorId: DesktopVscodeTunnelExtensionInput["editor"],
) {
  const env = { ...(yield* HostProcess.Environment) };
  // VS Code's launcher can otherwise forward commands to a remote extension host.
  delete env.VSCODE_IPC_HOOK_CLI;
  delete env.VSCODE_DEV;
  const editor = EDITORS.find((entry) => entry.id === editorId)!;
  const resolved = yield* resolveEditorCommand(editor, env);
  if (Option.isNone(resolved)) return null;
  const command = yield* resolveCommandPath(resolved.value.command, { env });
  if (command === null) return null;

  const fs = yield* FileSystem.FileSystem;
  const realPath = yield* fs.realPath(command);
  if (/[\\/]remote-cli[\\/]/i.test(realPath)) return null;
  if ((yield* HostProcess.Platform) !== "win32") {
    return { command, args: resolved.value.baseArgs, env };
  }

  const path = yield* Path.Path;
  const directory = path.dirname(realPath);
  const root = /[\\/]resources[\\/]app[\\/]bin$/i.test(directory)
    ? path.resolve(directory, "../../..")
    : /[\\/]bin$/i.test(directory)
      ? path.dirname(directory)
      : directory;
  const cli = path.join(root, "resources", "app", "out", "cli.js");
  const executable = path.join(root, editorId === "vscode" ? "Code.exe" : "Code - Insiders.exe");
  // Run the same entry point as the Windows launcher without going through a batch file.
  if ((yield* fs.exists(executable)) && (yield* fs.exists(cli))) {
    return {
      command: executable,
      args: [cli, ...resolved.value.baseArgs],
      env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
    };
  }
  return /\.exe$/i.test(realPath) ? { command, args: resolved.value.baseArgs, env } : null;
});

const runCli = Effect.fn("DesktopVscodeTunnelExtension.runCli")(
  function* (
    launch: { command: string; args: ReadonlyArray<string>; env: NodeJS.ProcessEnv },
    action: "list" | "install",
  ) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const args =
      action === "list" ? ["--list-extensions"] : ["--install-extension", REMOTE_TUNNELS_EXTENSION];
    const process = yield* spawner.spawn(
      ChildProcess.make(launch.command, [...launch.args, ...args], {
        env: launch.env,
        extendEnv: false,
        stdin: "ignore",
        stdout: action === "list" ? "pipe" : "ignore",
        stderr: "ignore",
        windowsHide: true,
        forceKillAfter: "1 second",
      }),
    );
    const [output, exitCode] = yield* Effect.all(
      [
        process.stdout.pipe(
          Stream.decodeText(),
          Stream.runFoldEffect(
            () => "",
            (text, chunk) =>
              text.length + chunk.length > MAX_EXTENSION_LIST_LENGTH
                ? Effect.fail("failed" as const)
                : Effect.succeed(text + chunk),
          ),
        ),
        process.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0) return yield* Effect.fail("failed" as const);
    return output;
  },
  Effect.scoped,
  (effect, _launch, action) =>
    Effect.timeout(effect, action === "list" ? "5 seconds" : "90 seconds"),
);

const hasRemoteTunnels = (output: string) =>
  output.split(/\r?\n/).some((line) => line.trim().toLowerCase() === REMOTE_TUNNELS_EXTENSION);

export const checkVscodeTunnelExtension = Effect.fn("DesktopVscodeTunnelExtension.check")(
  function* (input: DesktopVscodeTunnelExtensionInput) {
    const launch = yield* resolveLocalCli(input.editor).pipe(Effect.timeout("5 seconds"));
    if (launch === null) return "missing-editor" as const;
    if (hasRemoteTunnels(yield* runCli(launch, "list"))) return "ready" as const;
    if (!input.install) return "missing-extension" as const;
    yield* runCli(launch, "install");
    return hasRemoteTunnels(yield* runCli(launch, "list"))
      ? ("ready" as const)
      : ("failed" as const);
  },
  (effect, input) =>
    (input.install ? EDITOR_INSTALLS[input.editor].withPermit(effect) : effect).pipe(
      Effect.timeout(input.install ? "110 seconds" : "12 seconds"),
      Effect.orElseSucceed((): DesktopVscodeTunnelExtensionResult => "failed"),
    ),
);
