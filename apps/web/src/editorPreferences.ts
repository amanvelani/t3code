import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EDITORS, EditorId } from "@t3tools/contracts/editor";
import {
  mapAtomCommandResult,
  type AtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { parseFileUrlHref, splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages, msg } from "gt-react";
import { getLocalStorageItem, setLocalStorageItem, useLocalStorage } from "./hooks/useLocalStorage";
import { markedTextEnglish, type MarkedText } from "@t3tools/client-runtime/errors";
import { shellEnvironment } from "./state/shell";
import { useAtomCommand } from "./state/use-atom-command";
import { readEnvironmentScope, useEnvironmentScope } from "./state/session";
import { useRemoteOpenResolution } from "./remoteOpen";
import { openRemoteEditorOutcome, useRemoteEditorIds } from "./remoteEditor";

const LAST_EDITOR_KEY = "t3code:last-editor";

export class PreferredEditorEnvironmentRequiredError extends Schema.TaggedError<PreferredEditorEnvironmentRequiredError>()(
  "PreferredEditorEnvironmentRequiredError",
  {
    targetPath: Schema.String,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`Cannot open ${{ targetPath: this.targetPath }} because no environment is selected.`,
    ];
  }
}

export class PreferredEditorUnavailableError extends Schema.TaggedError<PreferredEditorUnavailableError>()(
  "PreferredEditorUnavailableError",
  {
    environmentId: EnvironmentId,
    targetPath: Schema.String,
    availableEditorIds: Schema.Array(EditorId),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`No available editor can open ${{ targetPath: this.targetPath }} in environment ${{ environmentId: this.environmentId }}.`,
    ];
  }
}

export function usePreferredEditor(availableEditors: ReadonlyArray<EditorId>) {
  const [lastEditor, setLastEditor] = useLocalStorage(LAST_EDITOR_KEY, null, EditorId);

  const effectiveEditor =
    lastEditor && availableEditors.includes(lastEditor)
      ? lastEditor
      : (EDITORS.find((editor) => availableEditors.includes(editor.id))?.id ?? null);

  return [effectiveEditor, setLastEditor] as const;
}

function readPreferredEditor(availableEditors: readonly EditorId[]): EditorId | null {
  const availableEditorIds = new Set(availableEditors);
  let stored: EditorId | null = null;
  try {
    stored = getLocalStorageItem(LAST_EDITOR_KEY, EditorId);
  } catch (error) {
    console.warn("Could not read the preferred editor.", error);
  }
  if (stored && availableEditorIds.has(stored)) return stored;
  return EDITORS.find((editor) => availableEditorIds.has(editor.id))?.id ?? null;
}

function persistPreferredEditor(editor: EditorId) {
  try {
    setLocalStorageItem(LAST_EDITOR_KEY, editor, EditorId);
  } catch (error) {
    console.warn("Could not save the preferred editor.", error);
  }
}

export function useOpenInPreferredEditor(
  environmentId: EnvironmentId | null,
  availableEditors: readonly EditorId[],
  projectRoot?: string,
) {
  return usePreferredEditorAction(environmentId, availableEditors, projectRoot).open;
}

export function usePreferredEditorAction(
  environmentId: EnvironmentId | null,
  availableEditors: readonly EditorId[],
  projectRoot?: string,
) {
  const m = useMessages();
  const { state: remote, isResolved } = useRemoteOpenResolution(environmentId);
  const remoteEditorIds = useRemoteEditorIds(environmentId, remote);
  const canOperateHost = useEnvironmentScope(
    remote.mode === "local-exec" ? environmentId : null,
    AuthOrchestrationOperateScope,
  );
  const editorIds = !isResolved
    ? []
    : remote.mode === "local-exec"
      ? availableEditors
      : remoteEditorIds;
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, {
    reportFailure: false,
  });
  type OpenInEditorError = AtomCommandFailure<Awaited<ReturnType<typeof openInEditor>>>;

  const open = async (
    targetPath: string,
    options?: { readonly exactPath?: boolean; readonly isFile?: boolean },
  ): Promise<
    AtomCommandResult<
      EditorId,
      | OpenInEditorError
      | PreferredEditorEnvironmentRequiredError
      | PreferredEditorUnavailableError
      | EnvironmentAuthorizationError
    >
  > => {
    if (environmentId === null) {
      return AsyncResult.failure(
        Cause.fail(
          new PreferredEditorEnvironmentRequiredError({
            targetPath,
          }),
        ),
      );
    }
    if (
      isResolved &&
      remote.mode === "local-exec" &&
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    ) {
      return AsyncResult.failure(
        Cause.fail(
          new EnvironmentAuthorizationError({
            requiredScope: AuthOrchestrationOperateScope,
            message: m(msg("This connection cannot open an editor on this environment.")),
          }),
        ),
      );
    }
    const unavailable = () =>
      AsyncResult.failure<EditorId, PreferredEditorUnavailableError>(
        Cause.fail(
          new PreferredEditorUnavailableError({
            environmentId,
            targetPath,
            availableEditorIds: editorIds,
          }),
        ),
      );
    const editor = readPreferredEditor(editorIds);
    if (!editor) return unavailable();
    const uri = /^file:\/\//iu.test(targetPath) ? parseFileUrlHref(targetPath) : null;
    const { line, column } = uri ? splitFilePathPosition("", uri.hash) : {};
    const cwd = uri ? safeDecodeURIComponent(uri.path) : targetPath;
    if (remote.mode !== "local-exec") {
      const position = uri
        ? { path: cwd, line, column }
        : options?.exactPath
          ? { path: cwd }
          : splitFilePathPosition(cwd);
      const outcome = await openRemoteEditorOutcome(remote, {
        environmentId,
        editor,
        absolutePath: position.path,
        isFile:
          options?.isFile ??
          (uri !== null || options?.exactPath === true || position.line !== undefined),
        ...(position.line === undefined ? {} : { line: position.line }),
        ...(position.column === undefined ? {} : { column: position.column }),
      });
      if (outcome === "cancelled") return AsyncResult.failure(Cause.interrupt());
      if (outcome === "unavailable") return unavailable();
      persistPreferredEditor(editor);
      return AsyncResult.success(editor);
    }
    persistPreferredEditor(editor);
    const result = await openInEditor({
      environmentId,
      input: {
        cwd,
        ...(uri ? { position: { line, column } } : options?.exactPath ? { position: {} } : {}),
        editor,
        ...(projectRoot ? { projectRoot } : {}),
      },
    });
    return mapAtomCommandResult(result, () => editor);
  };
  return {
    open,
    editorIds,
    canOpen: isResolved && (remote.mode === "local-exec" ? canOperateHost : editorIds.length > 0),
  };
}
