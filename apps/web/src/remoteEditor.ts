import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import { buildRemoteOpenUrl, isVscodeTunnelEditor } from "@t3tools/contracts/editor";
import type { EditorId } from "@t3tools/contracts/editor";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isAbsolutePath } from "@t3tools/shared/path";

import {
  openRemoteEditorUrl,
  resolveRemoteEditorIds,
  supportsRemoteEditorLinks,
  useRemoteCapableEditors,
  type RemoteOpenState,
} from "~/remoteOpen";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { requestVscodeTunnel } from "~/vscodeTunnel";

export function useRemoteEditorIds(environmentId: EnvironmentId | null, remote: RemoteOpenState) {
  const clientEditors = useRemoteCapableEditors();
  const canManageAccess = useEnvironmentScope(
    remote.mode === "remote-tunnel" ? environmentId : null,
    AuthAccessWriteScope,
  );
  return resolveRemoteEditorIds(
    remote,
    clientEditors,
    remote.mode === "remote-tunnel" && canManageAccess && supportsRemoteEditorLinks(navigator),
  );
}

interface RemoteEditorTarget {
  readonly environmentId: EnvironmentId;
  readonly editor: EditorId;
  readonly absolutePath: string;
  readonly isFile: boolean;
  readonly line?: number;
  readonly column?: number;
}

export async function openRemoteEditorOutcome(
  remote: RemoteOpenState,
  input: RemoteEditorTarget,
): Promise<"opened" | "cancelled" | "unavailable"> {
  const { environmentId, editor } = input;
  if (!isAbsolutePath(input.absolutePath)) return "unavailable";
  if (remote.mode === "remote-tunnel" && isVscodeTunnelEditor(editor)) {
    if (
      !supportsRemoteEditorLinks(navigator) ||
      !readEnvironmentScope(environmentId, AuthAccessWriteScope)
    ) {
      return "unavailable";
    }
    return (await requestVscodeTunnel({ ...input, editor })) ? "opened" : "cancelled";
  }
  if (!("host" in remote) || remote.host === undefined) return "unavailable";
  const url = buildRemoteOpenUrl({ ...input, ...remote.host });
  return url !== undefined && (await openRemoteEditorUrl(url)) ? "opened" : "unavailable";
}

export async function openRemoteEditor(
  remote: RemoteOpenState,
  input: RemoteEditorTarget,
): Promise<boolean> {
  return (await openRemoteEditorOutcome(remote, input)) === "opened";
}
