import type { VscodeTunnelInput, VscodeTunnelState } from "@t3tools/contracts/vscodeTunnel";

function waitForPoll(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    // oxlint-disable-next-line effecttsgo/global-timers -- This dialog uses a browser abort signal outside an Effect runtime.
    const timer = setTimeout(finish, 1_500);
    signal.addEventListener("abort", finish, { once: true });
  });
}

export async function runVscodeTunnelSetup({
  action,
  provider,
  requestId,
  signal,
  command,
  onState,
}: {
  readonly action: "setup" | "repair";
  readonly provider: "microsoft" | "github";
  readonly requestId: string;
  readonly signal: AbortSignal;
  readonly command: (
    input: VscodeTunnelInput,
    signal?: AbortSignal,
  ) => Promise<VscodeTunnelState | null>;
  readonly onState: (state: VscodeTunnelState) => void;
}): Promise<VscodeTunnelState | null> {
  if (signal.aborted) return null;
  const cancel = () => void command({ action: "cancel", requestId });
  signal.addEventListener("abort", cancel, { once: true });
  try {
    let state = await command({ action, provider, requestId });
    if (signal.aborted && (state?.status === "starting" || state?.status === "login")) cancel();
    while (!signal.aborted && state !== null) {
      onState(state);
      if (state.status !== "starting" && state.status !== "login") return state;
      await waitForPoll(signal);
      if (signal.aborted) return null;
      state = await command({ action: "poll", requestId }, signal);
    }
    if (!signal.aborted) cancel();
    return null;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
