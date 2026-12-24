import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPaths } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as ProcessRunner from "../processRunner.ts";

export const discover = Effect.fn("VscodeTunnel.discoverCli")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  if (platform !== "darwin" && platform !== "win32" && platform !== "linux") return [];

  const native = platform === "win32" ? "code-tunnel.exe" : "code-tunnel";
  const matches = yield* resolveCommandPaths("code", {
    until: () => false,
  });
  const nativeOnPath = yield* resolveCommandPaths(native, { until: () => false });
  const installed = [];
  if (platform === "darwin") {
    for (const root of ["/Applications", path.join(home, "Applications")]) {
      installed.push(path.join(root, "Visual Studio Code.app/Contents/Resources/app/bin", native));
    }
  }
  if (platform === "win32") {
    for (const root of [
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs"),
      env.ProgramFiles,
      env.ProgramW6432,
      env["ProgramFiles(x86)"],
    ]) {
      if (root) installed.push(path.join(root, "Microsoft VS Code", "bin", native));
    }
  }
  if (platform === "linux")
    installed.push(
      "/usr/share/code/bin/code-tunnel",
      "/snap/code/current/usr/share/code/bin/code-tunnel",
    );

  const candidates = new Set([...nativeOnPath, ...installed]);
  for (const match of matches) {
    const real = yield* fs.realPath(match).pipe(Effect.orElseSucceed(() => match));
    candidates.add(path.join(path.dirname(real), native));
    candidates.add(real);
  }

  const found = [];
  for (const candidate of candidates) {
    // The desktop wrappers can dispatch to a remote CLI under WSL. Invoke only native binaries.
    const header = yield* fs.open(candidate).pipe(
      Effect.flatMap((file) => file.readAlloc(4)),
      Effect.scoped,
      Effect.option,
    );
    if (header._tag === "None" || header.value._tag === "None") continue;
    const magic = Buffer.from(header.value.value).toString("hex");
    if (platform === "linux" && magic === "7f454c46") found.push(candidate);
    if (
      platform === "darwin" &&
      /^(feedface|feedfacf|cefaedfe|cffaedfe|cafebabe|cafebabf)$/.test(magic)
    ) {
      found.push(candidate);
    }
    if (platform === "win32" && magic.startsWith("4d5a")) {
      const desktop = yield* fs
        .exists(path.join(path.dirname(candidate), "resources/app/out/cli.js"))
        .pipe(Effect.orElseSucceed(() => true));
      if (!desktop) found.push(candidate);
    }
  }
  return found;
});

const Status = Schema.Struct({
  service_installed: Schema.Boolean,
  tunnel: Schema.NullOr(
    Schema.Struct({
      name: Schema.NullOr(Schema.String),
      tunnel: Schema.Literals(["Connected", "Disconnected"]),
      has_editor_link: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
    }),
  ),
});
const decodeStatus = Schema.decodeOption(Schema.fromJsonString(Status));
const decodeArguments = Schema.decodeOption(Schema.fromJsonString(Schema.Array(Schema.String)));

export const inspect = Effect.fn("VscodeTunnel.inspect")(function* (
  command: string,
  directory?: string,
) {
  const output = yield* run(command, ["status"], directory);
  if (output.code !== 0) return undefined;
  for (const line of output.stdout.trim().split(/\r?\n/).reverse()) {
    const decoded = decodeStatus(line);
    if (decoded._tag === "Some") return decoded.value;
  }
});

export const run = Effect.fn("VscodeTunnel.runCli")(function* (
  command: string,
  args: ReadonlyArray<string>,
  directory?: string,
  onCode?: (code: string) => void,
  isolatedLogin?: boolean,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const handle = yield* spawner.spawn(
    ChildProcess.make(
      command,
      ["tunnel", ...(directory === undefined ? [] : ["--cli-data-dir", directory]), ...args],
      {
        env: {
          VSCODE_CLI_NONINTERACTIVE: "1",
          VSCODE_CLI_ACCESS_TOKEN: undefined,
          VSCODE_CLI_REFRESH_TOKEN: undefined,
          VSCODE_CLI_DISABLE_KEYCHAIN_ENCRYPT: undefined,
          ...(isolatedLogin ? { VSCODE_CLI_USE_FILE_KEYCHAIN: "1" } : {}),
        },
        extendEnv: true,
        stdin: "ignore",
        forceKillAfter: "1 second",
      },
    ),
  );
  const output = (stream: typeof handle.stdout) => {
    let tail = "";
    const observed =
      onCode === undefined
        ? stream
        : stream.pipe(
            Stream.tap((chunk) =>
              Effect.sync(() => {
                const lines = (tail + Buffer.from(chunk).toString("utf8")).split(/\r?\n/);
                tail = (lines.pop() ?? "").slice(-512);
                for (const line of lines) {
                  const code =
                    /\b(?:enter (?:the )?code|use code)\s+([A-Z0-9]{4}-[A-Z0-9]{4}|[A-Z0-9]{8,12})(?=[\s.!]|$)/i.exec(
                      line,
                    )?.[1];
                  if (code !== undefined) onCode(code.toUpperCase());
                }
              }),
            ),
          );
    return collectUint8StreamText({ stream: observed, maxBytes: 32_768 });
  };
  const [stdout, , code] = yield* Effect.all(
    [output(handle.stdout), output(handle.stderr), handle.exitCode],
    { concurrency: "unbounded" },
  );
  return { stdout: stdout.text, code };
}, Effect.scoped);

type Registration = "none" | "managed" | "other" | "unknown";

export const registration = Effect.fn("VscodeTunnel.registration")(function* (
  directory: string,
  serviceInstalled: boolean,
): Effect.fn.Return<
  Registration,
  never,
  FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
> {
  const platform = yield* HostProcess.Platform;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const read = (command: string, args: ReadonlyArray<string>) =>
    runner.run({ command, args, timeout: "4 seconds", maxOutputBytes: 32_768 }).pipe(Effect.option);
  if (platform === "linux") {
    const unit = "code-tunnel.service";
    const result = yield* read("systemctl", [
      "--user",
      "show",
      "-p",
      "LoadState",
      "-p",
      "FragmentPath",
      "-p",
      "DropInPaths",
      "--",
      unit,
    ]);
    if (result._tag === "None") return "unknown";
    const fields = new Map(
      result.value.stdout.split(/\r?\n/).map((line) => {
        const equals = line.indexOf("=");
        return [line.slice(0, equals), line.slice(equals + 1)];
      }),
    );
    if (fields.get("LoadState") === "not-found" && !serviceInstalled) return "none";
    const fragment = fields.get("FragmentPath");
    if (!fragment || fields.get("DropInPaths") !== "") return "other";
    const actual = yield* fs.realPath(fragment).pipe(Effect.option);
    const expected = yield* fs.realPath(path.join(directory, unit)).pipe(Effect.option);
    return actual._tag === "Some" && expected._tag === "Some" && actual.value === expected.value
      ? "managed"
      : "other";
  }

  if (platform === "darwin") {
    const home = yield* HostProcess.HomeDirectory;
    const plist = path.join(home, "com.visualstudio.code.tunnel.plist");
    const exists = yield* fs.exists(plist).pipe(Effect.option);
    if (exists._tag === "None") return "unknown";
    if (!exists.value) return serviceInstalled ? "other" : "none";
    const result = yield* read("/usr/bin/plutil", [
      "-extract",
      "ProgramArguments",
      "json",
      "-o",
      "-",
      plist,
    ]);
    if (result._tag === "None" || result.value.code !== 0) return "other";
    const args = decodeArguments(result.value.stdout);
    if (args._tag === "None") return "other";
    const index = args.value.indexOf("--cli-data-dir");
    return index >= 0 && args.value[index + 1] === directory ? "managed" : "other";
  }

  if (platform === "win32") {
    const env = yield* HostProcess.Environment;
    if (!env.SystemRoot) return "unknown";
    const result = yield* read(path.join(env.SystemRoot, "System32", "reg.exe"), [
      "query",
      "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
    ]);
    if (result._tag === "None" || result.value.code !== 0) return "unknown";
    const entry = result.value.stdout
      .split(/\r?\n/)
      .map((line) => /^\s*Visual Studio Code Tunnel\s+REG_SZ\s+(.+)$/i.exec(line)?.[1])
      .find((line) => line !== undefined);
    if (!entry) return serviceInstalled ? "other" : "none";
    const args = entry.match(/"[^"]*"|[^\s"]+/g)?.map((value) => value.replace(/^"|"$/g, ""));
    const index = args?.indexOf("--cli-data-dir") ?? -1;
    return index >= 0 && args?.[index + 1]?.toLowerCase() === directory.toLowerCase()
      ? "managed"
      : "other";
  }
  return "unknown";
});
