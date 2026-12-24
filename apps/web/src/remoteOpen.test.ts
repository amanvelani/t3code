import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionProfile,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { buildRemoteOpenUrl, buildVscodeTunnelUrl } from "@t3tools/contracts/editor";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  remoteFallbackEditors,
  resolveRemoteEditorIds,
  resolveRemoteOpenState,
} from "./remoteOpen";

const environmentId = EnvironmentId.make("environment-1");

const primaryTarget = (httpBaseUrl: string) =>
  new PrimaryConnectionTarget({
    environmentId,
    label: "sol",
    httpBaseUrl,
    wsBaseUrl: httpBaseUrl.replace("http", "ws"),
  });

const sshRoute = (target: { readonly alias: string; readonly username: string | null }) => ({
  target: new SshConnectionTarget({ environmentId, label: "sol", connectionId: "ssh-1" }),
  profile: Option.some(
    new SshConnectionProfile({
      connectionId: "ssh-1",
      environmentId,
      label: "sol",
      target: { ...target, hostname: "sol.tail1234.ts.net", port: null },
    }),
  ),
});

const TAILSCALE_TARGETS = [
  { kind: "tailscale", host: "sol.tail1234.ts.net" },
  { kind: "mdns", host: "sol.local" },
] as const;

describe("resolveRemoteOpenState", () => {
  it("keeps exec behavior for a loopback primary target", () => {
    expect(
      resolveRemoteOpenState({
        target: primaryTarget("http://127.0.0.1:8000"),
        routes: [],
        isDesktopRenderer: false,
        remoteOpenTargets: TAILSCALE_TARGETS,
        hostEnvironmentId: null,
      }),
    ).toEqual({ mode: "local-exec" });
  });

  it("uses deep links for a primary target reached over the network", () => {
    expect(
      resolveRemoteOpenState({
        target: primaryTarget("https://sol.tail1234.ts.net"),
        routes: [],
        isDesktopRenderer: false,
        remoteOpenTargets: TAILSCALE_TARGETS,
        hostEnvironmentId: null,
      }),
    ).toEqual({
      mode: "remote-links",
      host: { kind: "tailscale", host: "sol.tail1234.ts.net" },
    });
  });

  it("leaves a bare desktop SSH alias for the editor to resolve through SSH config", () => {
    const state = resolveRemoteOpenState({
      target: new SshConnectionTarget({ environmentId, label: "sol", connectionId: "ssh-1" }),
      routes: [sshRoute({ alias: "sol", username: null })],
      isDesktopRenderer: true,
      remoteOpenTargets: [
        { kind: "tailscale", host: "sol.tail1234.ts.net", username: "server-user" },
      ],
      hostEnvironmentId: null,
    });
    expect(state).toEqual({ mode: "remote-links", host: { kind: "ssh-alias", host: "sol" } });
    if (state.mode !== "remote-links") throw new Error("Expected a remote link");
    expect(
      buildRemoteOpenUrl({ editor: "vscode", ...state.host, absolutePath: "/work/project" }),
    ).toBe("vscode://vscode-remote/ssh-remote+sol/work/project?windowId=_blank");
    expect(
      buildRemoteOpenUrl({ editor: "zed", ...state.host, absolutePath: "/work/project" }),
    ).toBe("zed://ssh/sol/work/project");
    expect(
      buildRemoteOpenUrl({ editor: "idea", ...state.host, absolutePath: "/work/project" }),
    ).toBe(
      "jetbrains://gateway/ssh/environment?h=sol&launchIde=true&ideHint=IU&projectHint=%2Fwork%2Fproject",
    );
  });

  it.each([
    { alias: "server", username: "admin-user" },
    { alias: "admin-user@server", username: null },
  ])("keeps one login username in editor links for $alias (username: '$username')", (sshTarget) => {
    const state = resolveRemoteOpenState({
      target: new SshConnectionTarget({ environmentId, label: "server", connectionId: "ssh-1" }),
      routes: [sshRoute(sshTarget)],
      isDesktopRenderer: true,
      remoteOpenTargets: TAILSCALE_TARGETS,
      hostEnvironmentId: null,
    });
    expect(state.mode).toBe("remote-links");
    if (state.mode !== "remote-links") throw new Error("Expected a remote link");
    expect(
      buildRemoteOpenUrl({ editor: "vscode", ...state.host, absolutePath: "/work/project" }),
    ).toBe("vscode://vscode-remote/ssh-remote+admin-user%40server/work/project?windowId=_blank");
    expect(
      buildRemoteOpenUrl({ editor: "zed", ...state.host, absolutePath: "/work/project" }),
    ).toBe("zed://ssh/admin-user@server/work/project");
    expect(
      buildRemoteOpenUrl({ editor: "idea", ...state.host, absolutePath: "/work/project" }),
    ).toBe(
      "jetbrains://gateway/ssh/environment?h=server&launchIde=true&ideHint=IU&projectHint=%2Fwork%2Fproject&u=admin-user",
    );
  });

  it("reports unavailable when a remote environment advertises no hosts", () => {
    for (const remoteOpenTargets of [[], undefined] as const) {
      expect(
        resolveRemoteOpenState({
          target: new RelayConnectionTarget({ environmentId, label: "sol" }),
          routes: [],
          isDesktopRenderer: false,
          remoteOpenTargets,
          hostEnvironmentId: null,
        }),
      ).toEqual({ mode: "remote-unavailable" });
    }
  });

  it("finds a Dev Tunnel behind another saved route and still honors an explicit SSH alias", () => {
    const httpBaseUrl = "https://project.usw2.devtunnels.ms";
    const bearerRoute = {
      target: new BearerConnectionTarget({ environmentId, label: "sol", connectionId: "tunnel" }),
      profile: Option.some(
        new BearerConnectionProfile({
          environmentId,
          label: "sol",
          connectionId: "tunnel",
          httpBaseUrl,
          wsBaseUrl: httpBaseUrl.replace("https:", "wss:"),
        }),
      ),
    };
    const target = new RelayConnectionTarget({ environmentId, label: "sol" });
    const input = {
      target,
      routes: [{ target, profile: Option.none() }, bearerRoute],
      isDesktopRenderer: true,
      remoteOpenTargets: [
        { kind: "mdns", host: "project.usw2.devtunnels.ms" },
        ...TAILSCALE_TARGETS,
      ] as const,
      hostEnvironmentId: null,
    };
    const remote = resolveRemoteOpenState(input);
    expect(remote).toEqual({ mode: "remote-tunnel", host: TAILSCALE_TARGETS[0] });
    expect(resolveRemoteEditorIds(remote, ["zed"], true)).toEqual(["zed", "vscode"]);
    expect(resolveRemoteEditorIds(remote, ["zed", "vscode"], false)).toEqual(["zed"]);
    expect(
      resolveRemoteOpenState({
        ...input,
        routes: [...input.routes, sshRoute({ alias: "box", username: null })],
      }),
    ).toEqual({
      mode: "remote-links",
      host: { kind: "ssh-alias", host: "box" },
    });
    expect(resolveRemoteOpenState({ ...input, hostEnvironmentId: environmentId })).toEqual({
      mode: "local-exec",
    });
  });

  it("offers VS Code through a primary Dev Tunnel without any SSH destination", () => {
    const remote = resolveRemoteOpenState({
      target: primaryTarget("https://project.usw2.devtunnels.ms"),
      routes: [],
      remoteOpenTargets: undefined,
      isDesktopRenderer: true,
      hostEnvironmentId: null,
    });
    expect(remote).toEqual({ mode: "remote-tunnel" });
    expect(resolveRemoteEditorIds(remote, ["cursor", "vscode-insiders"], true)).toEqual([
      "vscode-insiders",
    ]);
    expect(resolveRemoteEditorIds(remote, ["cursor", "vscode-insiders"], false)).toEqual([]);
  });
});

describe("remoteFallbackEditors", () => {
  it("keeps the VS Code fallback for remote links on a Mac", () => {
    expect(
      remoteFallbackEditors({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
        platform: "MacIntel",
        maxTouchPoints: 0,
      }),
    ).toEqual(["vscode"]);
  });
});

describe("buildRemoteOpenUrl", () => {
  it("adds a file position only for confirmed VS Code-family file targets", () => {
    const targets = [
      ["vscode", true, "vscode://vscode-remote/ssh-remote+sol/tmp/my%20file.md:1:1"],
      ["cursor", true, "cursor://vscode-remote/ssh-remote+sol/tmp/my%20file.md:1:1"],
      ["vscode", false, "vscode://vscode-remote/ssh-remote+sol/tmp/my%20file.md?windowId=_blank"],
      [
        "vscode",
        undefined,
        "vscode://vscode-remote/ssh-remote+sol/tmp/my%20file.md?windowId=_blank",
      ],
      ["zed", true, "zed://ssh/sol/tmp/my%20file.md"],
      [
        "pycharm",
        true,
        "jetbrains://gateway/ssh/environment?h=sol&launchIde=true&ideHint=PY&projectHint=%2Ftmp%2Fmy+file.md",
      ],
    ] as const;

    for (const [editor, isFile, expected] of targets) {
      expect(
        buildRemoteOpenUrl({
          editor,
          host: "sol",
          absolutePath: "/tmp/my file.md",
          ...(isFile === undefined ? {} : { isFile }),
        }),
        `${editor}, isFile=${isFile}`,
      ).toBe(expected);
    }
  });
});

describe("buildVscodeTunnelUrl", () => {
  it("encodes remote folders and file positions for POSIX and Windows", () => {
    expect(
      buildVscodeTunnelUrl({
        editor: "vscode",
        name: "dev_box--1",
        absolutePath: "/work/a b/#100%",
        isFile: false,
      }),
    ).toBe("vscode://vscode-remote/tunnel+dev_box--1/work/a%20b/%23100%25?windowId=_blank");
    expect(
      buildVscodeTunnelUrl({
        editor: "vscode-insiders",
        name: "box",
        absolutePath: "C:\\work\\my file.ts",
        isFile: true,
        line: 15,
        column: 8,
      }),
    ).toBe("vscode-insiders://vscode-remote/tunnel+box/C%3A/work/my%20file.ts:15:8");
  });

  it.each([
    ["box/work", "/file.ts"],
    ["box%23", "/file.ts"],
    ["box", "relative/file.ts"],
    ["box", "C:relative\\file.ts"],
    ["box", "/../work/file.ts"],
  ])("rejects unsafe tunnel names and paths (%s, %s)", (name, absolutePath) => {
    expect(
      buildVscodeTunnelUrl({ editor: "vscode", name, absolutePath, isFile: true }),
    ).toBeUndefined();
  });
});
