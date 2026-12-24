import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { browserClientOs } from "~/connection/clientMetadata";

interface VscodeTunnelTarget {
  readonly environmentId: EnvironmentId;
  readonly editor: "vscode" | "vscode-insiders";
  readonly absolutePath: string;
  readonly isFile: boolean;
  readonly line?: number;
  readonly column?: number;
}

export type VscodeTunnelRequest = {
  readonly id: number;
  readonly environmentId: EnvironmentId;
  readonly target: VscodeTunnelTarget | null;
  readonly signal: AbortSignal;
};

let pending: {
  readonly request: VscodeTunnelRequest;
  readonly controller: AbortController;
  readonly resolve: (opened: boolean) => void;
} | null = null;
let lastRequestId = 0;
const listeners = new Set<() => void>();

export function readVscodeTunnelRequest() {
  return pending?.request ?? null;
}

export function subscribeVscodeTunnelRequests(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && pending) finishVscodeTunnelRequest(pending.request, false);
  };
}

function settlePending(opened: boolean) {
  const current = pending;
  pending = null;
  current?.controller.abort();
  current?.resolve(opened);
}

export function finishVscodeTunnelRequest(request: VscodeTunnelRequest, opened: boolean) {
  if (pending?.request !== request) return;
  settlePending(opened);
  for (const listener of listeners) listener();
}

function beginRequest(environmentId: EnvironmentId, target: VscodeTunnelTarget | null) {
  if (listeners.size === 0) return Promise.resolve(false);
  settlePending(false);
  const controller = new AbortController();
  const request = { id: ++lastRequestId, environmentId, target, signal: controller.signal };
  return new Promise<boolean>((resolve) => {
    pending = { request, controller, resolve };
    for (const listener of listeners) listener();
  });
}

export function requestVscodeTunnel(input: VscodeTunnelTarget): Promise<boolean> {
  const os = browserClientOs(navigator);
  if (os === "Android" || os === "iOS") return Promise.resolve(false);
  return beginRequest(input.environmentId, input);
}

export function manageVscodeTunnel(environmentId: EnvironmentId): void {
  void beginRequest(environmentId, null);
}
