import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { assert, beforeEach, expect, it, vi } from "vite-plus/test";
import type { RemoteOpenState } from "./remoteOpen";

const state = vi.hoisted(() => ({
  allowed: new Set<string>(),
  accessWrite: new Set<string>(),
  remote: { mode: "local-exec" } as RemoteOpenState,
  run: vi.fn(),
  requestTunnel: vi.fn(),
  getPreference: vi.fn(),
  setPreference: vi.fn(),
}));

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useMessages: () => gt.mSource };
});
vi.mock("./state/shell", () => ({ shellEnvironment: { openInEditor: "openInEditor" } }));
vi.mock("./state/presentation", () => ({ environmentPresentations: {} }));
vi.mock("./state/use-atom-command", () => ({ useAtomCommand: () => state.run }));
vi.mock("./state/session", () => ({
  readEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthAccessWriteScope
      ? state.accessWrite.has(environmentId)
      : scope === AuthOrchestrationOperateScope && state.allowed.has(environmentId),
  useEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthAccessWriteScope
      ? state.accessWrite.has(environmentId)
      : scope === AuthOrchestrationOperateScope && state.allowed.has(environmentId),
}));
vi.mock(import("./remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenResolution: () => ({ state: state.remote, isResolved: true }),
  useRemoteCapableEditors: () => [],
}));
vi.mock("~/vscodeTunnel", () => ({ requestVscodeTunnel: state.requestTunnel }));
vi.mock("./hooks/useLocalStorage", () => ({
  getLocalStorageItem: state.getPreference,
  setLocalStorageItem: state.setPreference,
  useLocalStorage: vi.fn(),
}));

import { useOpenInPreferredEditor } from "./editorPreferences";

const primary = EnvironmentId.make("primary");
const secondary = EnvironmentId.make("secondary");

beforeEach(() => {
  state.allowed.clear();
  state.accessWrite.clear();
  state.remote = { mode: "local-exec" };
  state.run.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.requestTunnel.mockReset().mockResolvedValue(true);
  state.getPreference.mockReset().mockReturnValue(null);
  state.setPreference.mockReset();
});

it("does not use another environment's grant or change preferences when denied", async () => {
  state.allowed.add(primary);
  const open = useOpenInPreferredEditor(secondary, ["vscode"]);
  const result = await open("/work/readme.md");
  assert(result._tag === "Failure");
  const error = Cause.squash(result.cause);
  expect(error).toBeInstanceOf(EnvironmentAuthorizationError);
  expect(error).toMatchObject({ requiredScope: AuthOrchestrationOperateScope });
  expect(state.run).not.toHaveBeenCalled();
  expect(state.getPreference).not.toHaveBeenCalled();
  expect(state.setPreference).not.toHaveBeenCalled();
});

it.each([
  ["file:///work/read%20me.md", "/work/read me.md", {}],
  ["file:///work/report.txt:12#L5C3", "/work/report.txt:12", { line: 5, column: 3 }],
])(
  "sends a plain exact path for %s to compatible and older servers",
  async (uri, cwd, position) => {
    state.allowed.add(secondary);
    const open = useOpenInPreferredEditor(secondary, ["vscode"]);
    await open(uri);
    expect(state.run).toHaveBeenCalledExactlyOnceWith({
      environmentId: secondary,
      input: { cwd, position, editor: "vscode" },
    });
  },
);

it("keeps a numeric colon suffix in an exact plain path", async () => {
  state.allowed.add(secondary);
  const open = useOpenInPreferredEditor(secondary, ["vscode"]);
  await open("/work/report.txt:12", { exactPath: true });
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: secondary,
    input: { cwd: "/work/report.txt:12", position: {}, editor: "vscode" },
  });
});

it("opens a saved Devin preference", async () => {
  state.allowed.add(secondary);
  state.getPreference.mockReturnValue("devin");
  const open = useOpenInPreferredEditor(secondary, ["devin", "vscode", "file-manager"]);
  expect(await open("/work")).toMatchObject({ _tag: "Success", value: "devin" });
  expect(state.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: secondary,
    input: { cwd: "/work", editor: "devin" },
  });
});

it("opens file links and exact diff paths through the selected environment's VS Code tunnel", async () => {
  state.remote = { mode: "remote-tunnel" };
  state.accessWrite.add(secondary);
  const open = useOpenInPreferredEditor(secondary, []);
  expect(await open("file:///work/read%20me.md#L8C4")).toMatchObject({
    _tag: "Success",
    value: "vscode",
  });
  expect(await open("/work/report.txt:12", { exactPath: true })).toMatchObject({ _tag: "Success" });
  expect(state.requestTunnel.mock.calls).toEqual([
    [
      {
        environmentId: secondary,
        editor: "vscode",
        absolutePath: "/work/read me.md",
        isFile: true,
        line: 8,
        column: 4,
      },
    ],
    [
      {
        environmentId: secondary,
        editor: "vscode",
        absolutePath: "/work/report.txt:12",
        isFile: true,
      },
    ],
  ]);
  expect(state.run).not.toHaveBeenCalled();
});

it("rechecks access:write at launch and never falls back to the host GUI", async () => {
  state.remote = { mode: "remote-tunnel" };
  state.accessWrite.add(secondary);
  state.allowed.add(secondary);
  const open = useOpenInPreferredEditor(secondary, ["vscode"]);
  state.accessWrite.delete(secondary);
  state.accessWrite.add(primary);
  expect(await open("/work/file.md", { exactPath: true })).toMatchObject({ _tag: "Failure" });
  expect(state.requestTunnel).not.toHaveBeenCalled();
  expect(state.run).not.toHaveBeenCalled();
  expect(state.setPreference).not.toHaveBeenCalled();
});

it("treats dismissing VS Code tunnel setup as interruption and keeps the editor preference", async () => {
  state.remote = { mode: "remote-tunnel" };
  state.accessWrite.add(secondary);
  state.requestTunnel.mockResolvedValue(false);
  const open = useOpenInPreferredEditor(secondary, []);

  expect(isAtomCommandInterrupted(await open("/work"))).toBe(true);
  expect(state.run).not.toHaveBeenCalled();
  expect(state.setPreference).not.toHaveBeenCalled();
});
