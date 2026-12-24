import { isVscodeTunnelName } from "@t3tools/contracts/editor";
import { type AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { type VscodeTunnelInput, type VscodeTunnelState } from "@t3tools/contracts/vscodeTunnel";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { lock } from "proper-lockfile";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { allowsRemoteClients } from "../policy/managedLimits.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as Cli from "./vscodeTunnelCli.ts";

const EMPTY_STATE = { name: null, serviceInstalled: false, managed: false };
const BUSY = "A VS Code tunnel change is already in progress.";
type Session = {
  readonly sessionId: AuthSessionId;
  readonly invalidated: Effect.Effect<void>;
};

type Job = {
  readonly sessionId: AuthSessionId;
  readonly requestId: string;
  state: VscodeTunnelState;
  fiber?: Fiber.Fiber<void>;
};

export class VscodeTunnel extends Context.Service<
  VscodeTunnel,
  {
    readonly run: (session: Session, input: VscodeTunnelInput) => Effect.Effect<VscodeTunnelState>;
  }
>()("t3/environment/VscodeTunnel") {}

const failed = (
  error: string,
  state: ReturnType<typeof fields> = EMPTY_STATE,
): VscodeTunnelState => ({
  status: "failed",
  name: state.name,
  serviceInstalled: state.serviceInstalled,
  managed: state.managed,
  error,
});

function fields(state: VscodeTunnelState) {
  return { name: state.name, serviceInstalled: state.serviceInstalled, managed: state.managed };
}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const random = yield* SecureRandom.SecureRandom;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const scope = yield* Scope.Scope;
  const gate = yield* Semaphore.make(1);
  const cliContext = yield* Effect.context<
    | FileSystem.FileSystem
    | Path.Path
    | ChildProcessSpawner.ChildProcessSpawner
    | ProcessRunner.ProcessRunner
  >();
  const root = path.join(home, ".d3-vscode-tunnel");
  const directory = path.join(root, "cli");
  const nameFile = path.join(root, "name");
  let latest: Job | undefined;

  const readName = fs.readFileString(nameFile).pipe(
    Effect.map((value) => value.trim()),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
  );

  const rememberName = Effect.fn("VscodeTunnel.rememberName")(function* () {
    const existing = yield* readName;
    if (existing !== null) return existing;
    const id = yield* random.uuidV4();
    const name = `d3-${id.replaceAll("-", "").slice(0, 17)}`;
    if (!isVscodeTunnelName(name)) return null;
    yield* writeFileStringAtomically({ filePath: nameFile, contents: name });
    return name;
  });

  const statusOf = (command: string, dataDir?: string) =>
    Cli.inspect(command, dataDir).pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => undefined),
    );

  const discover = Effect.fn("VscodeTunnel.discover")(function* () {
    const commands = yield* Cli.discover();
    for (const command of commands) {
      const observed = yield* statusOf(command);
      if (observed === undefined) continue;
      const name = yield* readName;
      if (name !== null && !isVscodeTunnelName(name)) {
        return { state: failed("D3 could not read its saved VS Code tunnel name.") };
      }
      const owned = name === null ? undefined : yield* statusOf(command, directory);
      if (name !== null && owned === undefined) {
        return { state: failed("D3 could not read the status of its VS Code tunnel.") };
      }
      const serviceInstalled = observed.service_installed || owned?.service_installed === true;
      const registration = yield* Cli.registration(directory, serviceInstalled);
      const managed =
        name !== null &&
        registration === "managed" &&
        (owned?.tunnel == null || owned.tunnel.name === name);
      const connectable = (tunnel: typeof observed.tunnel) =>
        tunnel?.tunnel === "Connected" &&
        tunnel.has_editor_link !== false &&
        tunnel.name !== null &&
        isVscodeTunnelName(tunnel.name)
          ? tunnel.name
          : null;
      const connected = connectable(observed.tunnel) ?? connectable(owned?.tunnel ?? null);
      const state: VscodeTunnelState = {
        status: connected === null ? "inactive" : "connected",
        name: connected ?? (managed ? name : null),
        serviceInstalled,
        managed: managed && (connected === null || connected === name),
      };
      return { command, state, registration, observed, owned };
    }
    return {
      state:
        commands.length === 0
          ? { ...EMPTY_STATE, status: "missing" as const }
          : failed("VS Code CLI tunnel status is unavailable on this host."),
    };
  });

  const hostLock = fs.makeDirectory(root, { recursive: true, mode: 0o700 }).pipe(
    Effect.andThen(
      Effect.acquireRelease(
        Effect.tryPromise({
          try: () => lock(root, { stale: 30_000, onCompromised: () => undefined }),
          catch: () => BUSY,
        }),
        (release) => Effect.promise(() => release().catch(() => undefined)),
      ),
    ),
  );

  const canChange = (snapshot: Effect.Success<ReturnType<typeof discover>>) =>
    snapshot.command !== undefined &&
    snapshot.observed?.tunnel === null &&
    (!snapshot.owned?.tunnel || snapshot.state.managed) &&
    (snapshot.registration === "none" || snapshot.state.managed);

  const setup = Effect.fn("VscodeTunnel.setup")(function* (job: Job, input: VscodeTunnelInput) {
    yield* hostLock;
    const initial = yield* discover();
    const repair = input.action === "repair";
    if (!initial.command || (initial.state.status === "connected" && !repair)) {
      return initial.state;
    }
    if (!canChange(initial) || (repair && !initial.state.managed)) {
      return failed(
        "D3 cannot replace an existing or unverified VS Code tunnel service.",
        initial.state,
      );
    }
    if (!repair && initial.state.serviceInstalled) {
      return failed("Repair the existing D3 VS Code tunnel to reconnect it.", initial.state);
    }
    const name = yield* rememberName();
    if (name === null) return failed("D3 could not save a valid VS Code tunnel name.");
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });

    const account = yield* Cli.run(initial.command, ["user", "show"], directory).pipe(
      Effect.timeout("5 seconds"),
    );
    const signedIn = account.code === 0 ? signedInProvider(account.stdout) : undefined;
    const provider = input.provider ?? signedIn ?? "microsoft";
    const starting = { ...fields(initial.state), name, status: "starting" as const };
    job.state = starting;
    const publishCode = (code: string) => {
      job.state = { ...starting, status: "login", provider, code };
    };
    if (repair || signedIn !== provider) {
      const login = yield* Cli.run(
        initial.command,
        ["user", "login", "--provider", provider],
        directory,
        publishCode,
        true,
      );
      job.state = starting;
      if (login.code !== 0) return failed("VS Code sign-in failed. Try again.", starting);
    }

    // The OS service slot is shared even outside D3's CLI data directory.
    const current = yield* discover();
    if (current.state.status === "connected" && !repair) return current.state;
    if (
      current.command !== initial.command ||
      !canChange(current) ||
      (repair && (!current.state.managed || current.state.name !== name))
    ) {
      return failed(
        "The VS Code tunnel changed during setup. Check its status and try again.",
        current.state,
      );
    }
    if (
      current.state.managed &&
      (current.state.serviceInstalled || current.owned?.tunnel != null)
    ) {
      const removed = yield* Cli.run(initial.command, ["service", "uninstall"], directory).pipe(
        Effect.timeout("20 seconds"),
      );
      if (removed.code !== 0)
        return failed("D3 could not restart its VS Code tunnel service.", current.state);
    }

    const installed = yield* Cli.run(
      initial.command,
      ["service", "install", "--accept-server-license-terms", "--name", name],
      directory,
      publishCode,
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          job.state = starting;
        }),
      ),
    );
    if (installed.code !== 0) {
      const current = yield* discover();
      return failed(
        "VS Code could not install the tunnel service. Check the host's user service manager.",
        current.state,
      );
    }
    const verify = Effect.gen(function* () {
      while (true) {
        const state = (yield* discover()).state;
        if (
          state.status === "connected" &&
          state.name === name &&
          state.managed &&
          state.serviceInstalled
        )
          return state;
        yield* Effect.sleep("1 second");
      }
    });
    return yield* verify.pipe(
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () =>
          discover().pipe(
            Effect.map(({ state }) =>
              failed("The VS Code tunnel service did not connect in time.", state),
            ),
          ),
      }),
    );
  }, Effect.scoped);

  const disable = Effect.fn("VscodeTunnel.disable")(
    function* () {
      yield* hostLock;
      const current = yield* discover();
      if (!current.command || !current.state.managed) return current.state;
      if (!current.state.serviceInstalled && current.owned?.tunnel == null) return current.state;
      const output = yield* Cli.run(current.command, ["service", "uninstall"], directory).pipe(
        Effect.timeout("20 seconds"),
      );
      const { state, owned } = yield* discover();
      return output.code === 0 && owned?.tunnel == null && !state.serviceInstalled
        ? state
        : failed("D3 could not confirm that its VS Code tunnel service stopped.", state);
    },
    Effect.scoped,
    Effect.catch((error) =>
      Effect.succeed(failed(error === BUSY ? BUSY : "Could not disable the VS Code tunnel.")),
    ),
  );

  const run = Effect.fn("VscodeTunnel.run")(
    function* (session: Session, input: VscodeTunnelInput) {
      const { action, requestId } = input;
      if (action === "status") {
        if (latest?.fiber) return { ...fields(latest.state), status: "starting" as const };
        return (yield* discover()).state;
      }
      if (action === "disable") {
        return yield* gate.withPermits(1)(
          Effect.suspend(() => (latest?.fiber ? Effect.succeed(failed(BUSY)) : disable())),
        );
      }
      if (requestId === undefined) return failed("A VS Code tunnel request ID is required.");

      return yield* gate.withPermits(1)(
        Effect.gen(function* () {
          const sameRequest =
            latest?.requestId === requestId && latest.sessionId === session.sessionId
              ? latest
              : undefined;
          if (action === "poll") {
            return (
              sameRequest?.state ??
              failed("This VS Code tunnel request has ended. Check its status.")
            );
          }
          if (action === "cancel") {
            if (!sameRequest)
              return failed("This VS Code tunnel request has ended. Check its status.");
            if (!sameRequest.fiber) return sameRequest.state;
            yield* Fiber.interrupt(sameRequest.fiber);
            sameRequest.state = (yield* discover()).state;
            return sameRequest.state;
          }
          if (sameRequest) return sameRequest.state;
          if (latest?.fiber) return failed(BUSY);
          if (!allowsRemoteClients(policy)) {
            return failed("Managed policy disallows remote access to this host.");
          }

          const job: Job = {
            sessionId: session.sessionId,
            requestId,
            state: { ...EMPTY_STATE, status: "starting" },
          };
          latest = job;
          const work = setup(job, input).pipe(
            Effect.timeoutOrElse({
              duration: "15 minutes",
              orElse: () =>
                Effect.succeed(failed("VS Code tunnel setup timed out.", fields(job.state))),
            }),
            Effect.catch((error) =>
              Effect.succeed(
                failed(
                  error === BUSY ? BUSY : "VS Code tunnel setup failed on this host.",
                  fields(job.state),
                ),
              ),
            ),
            Effect.raceFirst(
              session.invalidated.pipe(Effect.as(failed("The initiating session ended."))),
            ),
            Effect.tap((state) =>
              Effect.sync(() => {
                job.state = state;
              }),
            ),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                job.state = failed("VS Code tunnel setup was cancelled.", fields(job.state));
              }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                delete job.fiber;
              }),
            ),
            Effect.asVoid,
          );
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              job.fiber = yield* Effect.forkIn(work, scope, { uninterruptible: false });
            }),
          );
          return job.state;
        }),
      );
    },
    Effect.orElseSucceed(() => failed("Could not inspect the VS Code tunnel on this host.")),
    Effect.provide(cliContext),
  );

  return VscodeTunnel.of({ run });
});

function signedInProvider(output: string): VscodeTunnelInput["provider"] {
  const match = /^logged in with provider (microsoft|github)$/im.exec(output);
  return match?.[1]?.toLowerCase() === "github" ? "github" : match ? "microsoft" : undefined;
}

export const layer = Layer.effect(VscodeTunnel, make);
