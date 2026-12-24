import { useAtomValue } from "@effect/atom-react";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { runVscodeTunnelSetup } from "@t3tools/client-runtime/vscode-tunnel-setup";
import { buildVscodeTunnelUrl } from "@t3tools/contracts/editor";
import { type DesktopVscodeTunnelExtensionResult } from "@t3tools/contracts/ipc";
import { type VscodeTunnelInput, type VscodeTunnelState } from "@t3tools/contracts/vscodeTunnel";
import { T, useGT, Var } from "gt-react";
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";

import { openRemoteEditorUrl } from "~/remoteOpen";
import { useEnvironment } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  finishVscodeTunnelRequest,
  readVscodeTunnelRequest,
  subscribeVscodeTunnelRequests,
  type VscodeTunnelRequest,
} from "~/vscodeTunnel";
import { DialogWindow } from "./DialogWindow";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { Spinner } from "./ui/spinner";

type Provider = NonNullable<VscodeTunnelInput["provider"]>;
type ExtensionState = DesktopVscodeTunnelExtensionResult | "manual" | "install-failed";

const SIGN_IN_URL = {
  microsoft: "https://microsoft.com/devicelogin",
  github: "https://github.com/login/device",
} as const;
const PROVIDER_LABEL = { microsoft: "Microsoft", github: "GitHub" } as const;
const EXTENSION_URL = "https://marketplace.visualstudio.com/items?itemName=ms-vscode.remote-server";
const LICENSE_URL = "https://aka.ms/vscode-server-license";
const TUNNEL_DOCS_URL = "https://code.visualstudio.com/docs/remote/tunnels";

function TunnelLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a className="underline underline-offset-2" href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

function HostStatus({ state }: { state: VscodeTunnelState }) {
  switch (state.status) {
    case "missing":
      return <T>VS Code tunnel is not installed.</T>;
    case "inactive":
      return <T>VS Code tunnel is stopped.</T>;
    case "starting":
      return <T>VS Code tunnel is starting.</T>;
    case "login":
      return <T>VS Code tunnel is waiting for sign-in.</T>;
    case "connected":
      return (
        <T>
          Connected as <Var>{state.name ?? ""}</Var>.
        </T>
      );
    case "failed":
      return <T>VS Code tunnel needs attention.</T>;
  }
}

export function VscodeTunnelDialogHost() {
  const request = useSyncExternalStore(subscribeVscodeTunnelRequests, readVscodeTunnelRequest);
  if (request === null) return null;
  return <VscodeTunnelDialog key={request.id} request={request} />;
}

function VscodeTunnelDialog({ request }: { request: VscodeTunnelRequest }) {
  const gt = useGT();
  const { environmentId, target, signal } = request;
  const environment = useEnvironment(environmentId);
  const canRead = useAtomValue(
    serverEnvironment.vscodeTunnel.permissionAtom(environmentId, { action: "status" }),
  );
  const canManage = useAtomValue(
    serverEnvironment.vscodeTunnel.permissionAtom(environmentId, { action: "setup" }),
  );
  const run = useAtomCommand(serverEnvironment.vscodeTunnel, {
    reportFailure: false,
    reportDefect: false,
  });
  const [visible, setVisible] = useState(target === null);
  const [host, setHost] = useState<Omit<VscodeTunnelState, "code"> | null>(null);
  const [extension, setExtension] = useState<ExtensionState>("manual");
  const [provider, setProvider] = useState<Provider>("microsoft");
  const [busy, setBusy] = useState<"check" | "extension" | "setup" | "disable" | "open" | null>(
    "check",
  );
  const [error, setError] = useState<string | null>(null);
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [deviceLogin, setDeviceLogin] = useState<{ provider: Provider; code: string } | null>(null);
  const close = () => finishVscodeTunnelRequest(request, false);

  const command = async (input: VscodeTunnelInput, commandSignal?: AbortSignal) => {
    const result = await run(
      { environmentId, input },
      commandSignal ? { signal: commandSignal } : undefined,
    );
    return result._tag === "Success" ? result.value : null;
  };

  const checkExtension = async (install: boolean): Promise<ExtensionState> => {
    const desktop = window.desktopBridge;
    const probe = desktop?.vscodeTunnelExtension;
    if (target === null || !probe) return "manual";
    const result = await settlePromise(() => probe({ editor: target.editor, install }));
    return result._tag === "Success" ? result.value : "failed";
  };

  const openEditor = async (name: string | null, currentSignal: AbortSignal) => {
    if (!target || currentSignal.aborted) return;
    setBusy("open");
    const url = name === null ? undefined : buildVscodeTunnelUrl({ ...target, name });
    const result = url === undefined ? null : await settlePromise(() => openRemoteEditorUrl(url));
    if (currentSignal.aborted) return;
    if (result?._tag === "Success" && result.value) {
      finishVscodeTunnelRequest(request, true);
      return;
    }
    setError(
      url === undefined
        ? gt`Could not build a VS Code link. Refresh the tunnel status and try the workspace or file again.`
        : gt`Could not open VS Code on this device. Install or reopen the selected VS Code app, then try again.`,
    );
    setVisible(true);
    setBusy(null);
  };

  const check = async (currentSignal: AbortSignal, autoOpen: boolean) => {
    const [result, local] = await Promise.all([
      canRead
        ? command(
            { action: "status" },
            AbortSignal.any([currentSignal, AbortSignal.timeout(15_000)]),
          )
        : null,
      checkExtension(false),
    ]);
    if (currentSignal.aborted) return;
    setExtension(local);
    if (result) {
      const { code: _code, ...status } = result;
      setHost(status);
    } else {
      setHost(null);
    }
    if (
      autoOpen &&
      target &&
      result?.status === "connected" &&
      (local === "ready" || local === "manual")
    ) {
      await openEditor(result.name, currentSignal);
      return;
    }
    if (canRead && result === null) {
      setError(
        gt`Could not check the VS Code tunnel. Check that the host is online and supports VS Code tunnels, then refresh.`,
      );
    }
    setVisible(true);
    setBusy(null);
  };

  const checkOnOpen = useEffectEvent(check);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read the selected host and local desktop when a new request arrives.
  useEffect(() => {
    const controller = new AbortController();
    const pending = AbortSignal.any([signal, controller.signal]);
    queueMicrotask(() => {
      if (!pending.aborted) void checkOnOpen(pending, true);
    });
    return () => controller.abort();
  }, [signal]);

  const refresh = () => {
    setError(null);
    setConfirmDisable(false);
    setBusy("check");
    void check(signal, false);
  };

  const installExtension = async () => {
    setError(null);
    setBusy("extension");
    const local = await checkExtension(true);
    if (signal.aborted) return;
    setExtension(local);
    if (local === "ready" && host?.status === "connected") {
      await openEditor(host.name, signal);
      return;
    }
    setBusy(null);
  };

  const setup = async () => {
    if (!canSetup || !host) return;
    // oxlint-disable-next-line effecttsgo/crypto-random-uuid -- The renderer assigns the server's operation UUID at consent time.
    const requestId = globalThis.crypto?.randomUUID?.();
    if (!requestId) {
      setError(gt`Open D3 over a secure connection to set up a VS Code tunnel.`);
      return;
    }
    setError(null);
    if (needsExtension) {
      setBusy("extension");
      const local = await checkExtension(true);
      if (signal.aborted) return;
      setExtension(local === "failed" || local === "missing-extension" ? "install-failed" : local);
      if (local !== "ready") {
        setError(
          gt`Could not install Remote - Tunnels. Install it from the extension page, then refresh and try again.`,
        );
        setBusy(null);
        return;
      }
    }
    setBusy("setup");
    const result = await runVscodeTunnelSetup({
      action: host.managed ? "repair" : "setup",
      provider,
      requestId,
      signal,
      command,
      onState: ({ code, ...state }) => {
        setHost(state);
        const loginProvider = state.provider ?? provider;
        const format = /^(?:[A-Z0-9]{4}-[A-Z0-9]{4}|[A-Z0-9]{8,12})$/;
        setDeviceLogin(
          state.status === "login" && code && format.test(code)
            ? { provider: loginProvider, code }
            : null,
        );
      },
    });
    if (signal.aborted) return;
    setDeviceLogin(null);
    if (result === null) {
      setHost(null);
      setError(
        gt`Lost contact during tunnel setup. Reconnect to the host and refresh its status before trying again.`,
      );
    } else if (result.status === "connected" && target && extension !== "manual") {
      await openEditor(result.name, signal);
      return;
    } else if (result.status !== "connected" && !result.error) {
      setError(
        gt`The host did not start a tunnel. Check that VS Code is available on the host, then try again.`,
      );
    }
    setBusy(null);
  };

  const disable = async () => {
    if (!canManage || !host?.managed || !host.serviceInstalled || !confirmDisable) return;
    setError(null);
    setConfirmDisable(false);
    setBusy("disable");
    const result = await command({ action: "disable" });
    if (signal.aborted) return;
    if (result === null) {
      setError(gt`Could not disable the tunnel. Check the host connection and try again.`);
    } else {
      const { code: _code, ...status } = result;
      setHost(status);
    }
    setBusy(null);
  };

  const editorLabel = target?.editor === "vscode-insiders" ? "VS Code Insiders" : "VS Code";
  const hostLabel = environment?.label ?? environmentId;
  const needsExtension = target !== null && extension !== "ready" && extension !== "manual";
  const externalService =
    host !== null && !host.managed && (host.serviceInstalled || host.status === "connected");
  const transitionInProgress = host?.status === "starting" || host?.status === "login";
  const canConfigure =
    canManage &&
    host !== null &&
    host.status !== "missing" &&
    !externalService &&
    !transitionInProgress;
  const canSetup =
    canConfigure &&
    extension !== "missing-editor" &&
    (target === null || host.status !== "connected");
  const canDisable = canManage && host?.managed === true && host.serviceInstalled;
  const canOpen = target !== null && host?.status === "connected" && !needsExtension;

  return (
    <DialogWindow onWindowClosed={close}>
      <Dialog
        open={visible}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>VS Code tunnel</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Host <Var>{hostLabel}</Var>
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-4 text-sm">
              {!canRead ? (
                <p>
                  <T>
                    Use a connection with permission to manage access on this host to check its
                    tunnel.
                  </T>
                </p>
              ) : host && !(busy === "setup" && host.status === "login") ? (
                <p>
                  <HostStatus state={host} />
                </p>
              ) : null}
              {error || host?.error ? (
                <p role="alert" className="wrap-anywhere text-destructive">
                  {error ?? host?.error}
                </p>
              ) : null}
              {busy !== null ? (
                <div role="status" className="flex items-center gap-2 text-muted-foreground">
                  <Spinner size="sm" aria-hidden />
                  {busy === "check"
                    ? gt`Checking tunnel status…`
                    : busy === "extension"
                      ? gt`Installing Remote - Tunnels on this device…`
                      : busy === "disable"
                        ? gt`Disabling the service on the host…`
                        : busy === "open"
                          ? gt`Opening VS Code…`
                          : deviceLogin
                            ? gt`Waiting for sign-in…`
                            : gt`Setting up the service on the host…`}
                </div>
              ) : null}
              {deviceLogin ? (
                <div className="flex flex-col items-start gap-2">
                  <p>
                    <T>
                      Open the sign-in page and enter this device code. Use the same account in VS
                      Code.
                    </T>
                  </p>
                  <code className="select-all rounded-md border bg-muted px-3 py-2 text-base">
                    {deviceLogin.code}
                  </code>
                  <TunnelLink href={SIGN_IN_URL[deviceLogin.provider]}>
                    <T>
                      Sign in with <Var>{PROVIDER_LABEL[deviceLogin.provider]}</Var>
                    </T>
                  </TunnelLink>
                </div>
              ) : null}
              {busy === null && target ? (
                <>
                  {extension === "missing-editor" ? (
                    <p>
                      <T>
                        Install <Var>{editorLabel}</Var> on this device, then check again.
                      </T>{" "}
                      <TunnelLink href="https://code.visualstudio.com/download">
                        <T>Download VS Code</T>
                      </TunnelLink>
                    </p>
                  ) : null}
                  {extension === "install-failed" ||
                  (!canSetup && (extension === "missing-extension" || extension === "failed")) ? (
                    <p>
                      <T>
                        Install the Remote - Tunnels extension in <Var>{editorLabel}</Var> on this
                        device.
                      </T>{" "}
                      <TunnelLink href={EXTENSION_URL}>
                        <T>Open extension page</T>
                      </TunnelLink>
                    </p>
                  ) : null}
                  {extension === "manual" ? (
                    <p>
                      <T>
                        To open the tunnel on this device, install <Var>{editorLabel}</Var> and the{" "}
                        <TunnelLink href={EXTENSION_URL}>Remote - Tunnels extension</TunnelLink>.
                      </T>
                    </p>
                  ) : null}
                </>
              ) : null}
              {busy === "setup" && host?.status === "login" && !deviceLogin ? (
                <p>
                  <T>
                    The host did not provide a usable sign-in code. Cancel and try signing in again.
                  </T>
                </p>
              ) : null}
              {busy === null && host?.status === "missing" ? (
                <p>
                  <T>
                    Install the VS Code CLI on <Var>{hostLabel}</Var>, then refresh the status.{" "}
                    <TunnelLink href={TUNNEL_DOCS_URL}>View the host setup instructions</TunnelLink>
                    .
                  </T>
                </p>
              ) : null}
              {busy === null && canRead && !canManage ? (
                <p>
                  <T>
                    Setting up or changing the host service requires permission to manage access and
                    use the host terminal.
                  </T>
                </p>
              ) : null}
              {busy === null && externalService ? (
                <p>
                  <T>
                    This service is managed outside D3. Manage it from VS Code or the terminal on
                    the host.
                  </T>
                </p>
              ) : null}
              {busy === null && confirmDisable ? (
                <p>
                  <T>
                    Disable the D3-managed VS Code tunnel service on <Var>{hostLabel}</Var>? This
                    disconnects editors using the tunnel.
                  </T>
                </p>
              ) : null}
              {busy === null && canSetup && !confirmDisable ? (
                <div className="space-y-2">
                  <p>
                    <T>
                      This configures a background service on <Var>{hostLabel}</Var>. The account
                      you sign in with can access this machine through VS Code. Continuing accepts
                      the <TunnelLink href={LICENSE_URL}>VS Code Server license terms</TunnelLink>.
                    </T>
                  </p>
                  {needsExtension ? (
                    <p>
                      <T>
                        D3 will also install the Remote - Tunnels extension in{" "}
                        <Var>{editorLabel}</Var> on this device before starting host setup.
                      </T>
                    </p>
                  ) : null}
                  <Select
                    value={provider}
                    onValueChange={(next) => {
                      if (next) setProvider(next);
                    }}
                  >
                    <SelectTrigger className="w-fit" aria-label={gt`Sign-in provider`}>
                      <SelectValue>{PROVIDER_LABEL[provider]}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="microsoft">{PROVIDER_LABEL.microsoft}</SelectItem>
                      <SelectItem value="github">{PROVIDER_LABEL.github}</SelectItem>
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={confirmDisable ? () => setConfirmDisable(false) : close}
            >
              {busy === "setup" || confirmDisable ? gt`Cancel` : gt`Close`}
            </Button>
            {busy === null && !confirmDisable ? (
              <>
                {canRead ? (
                  <Button variant="outline" onClick={refresh}>
                    <T>Refresh status</T>
                  </Button>
                ) : null}
                {canDisable && target === null ? (
                  <Button variant="destructive-outline" onClick={() => setConfirmDisable(true)}>
                    <T>Disable…</T>
                  </Button>
                ) : null}
                {host?.status === "connected" &&
                needsExtension &&
                extension !== "missing-editor" ? (
                  <Button onClick={() => void installExtension()}>
                    <T>Install extension</T>
                  </Button>
                ) : null}
                {canOpen ? (
                  <Button onClick={() => void openEditor(host.name, signal)}>
                    <T>Open in VS Code</T>
                  </Button>
                ) : null}
                {canSetup ? (
                  <Button onClick={() => void setup()}>
                    {host.managed ? gt`Agree and repair` : gt`Agree and set up`}
                  </Button>
                ) : null}
              </>
            ) : null}
            {busy === null && confirmDisable && canDisable ? (
              <Button variant="destructive" onClick={() => void disable()}>
                <T>Disable tunnel</T>
              </Button>
            ) : null}
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </DialogWindow>
  );
}
