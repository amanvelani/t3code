import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "vite-plus/test";
import {
  isServerNetworkAccessible,
  parsePairingUrlFields,
  parseRemotePairingFields,
  resolveLocalVersionStatusLabel,
} from "./ConnectionsSettings.logic";

describe("isServerNetworkAccessible", () => {
  const served = [{ kind: "tailnet", httpBaseUrl: "https://host.example.ts.net:8443/" }] as const;
  it.each([
    { authPolicy: "remote-reachable", directEndpoints: undefined, expected: true },
    { authPolicy: "loopback-browser", directEndpoints: undefined, expected: false },
    { authPolicy: "loopback-browser", directEndpoints: served, expected: true },
  ] as const)("$authPolicy with $directEndpoints.length endpoints", (row) => {
    expect(isServerNetworkAccessible(row)).toBe(row.expected);
  });
});

describe("parsePairingUrlFields and parseRemotePairingFields", () => {
  it("extracts host and pairingCode from standard pairing url", () => {
    const parsed = parsePairingUrlFields("https://desk.example.com/pair#token=pair-secret");
    expect(parsed).toEqual({
      host: "https://desk.example.com",
      pairingCode: "pair-secret",
      pairingUrl: "https://desk.example.com/pair#token=pair-secret",
    });
  });

  it("extracts tunnelToken from hash fragment and preserves pairingUrl", () => {
    const url =
      "https://tunnel-123.devtunnels.ms/pair#token=pair-secret&tunnelToken=tunnel-tok-456";
    const parsed = parsePairingUrlFields(url);
    expect(parsed).toEqual({
      host: "https://tunnel-123.devtunnels.ms",
      pairingCode: "pair-secret",
      tunnelToken: "tunnel-tok-456",
      pairingUrl: url,
    });
  });

  it("keeps tunnel credentials out of query parameter parsing", () => {
    const url =
      "https://tunnel-123.devtunnels.ms/pair?token=pair-secret&tunnelToken=tunnel-tok-456";
    const parsed = parsePairingUrlFields(url);
    expect(parsed).toEqual({
      host: "https://tunnel-123.devtunnels.ms",
      pairingCode: "pair-secret",
      pairingUrl: url,
    });
  });

  it("passes tunnelToken and pairingUrl through parseRemotePairingFields", () => {
    const result = parseRemotePairingFields({
      host: "https://tunnel-123.devtunnels.ms",
      pairingCode: "pair-code-123",
      tunnelToken: "tunnel-token-abc",
      pairingUrl:
        "https://tunnel-123.devtunnels.ms/pair#token=pair-code-123&tunnelToken=tunnel-token-abc",
    });
    expect(result).toEqual({
      host: "https://tunnel-123.devtunnels.ms",
      pairingCode: "pair-code-123",
      tunnelToken: "tunnel-token-abc",
      pairingUrl:
        "https://tunnel-123.devtunnels.ms/pair#token=pair-code-123&tunnelToken=tunnel-token-abc",
    });
  });

  it("parses full pairing url pasted in host field via parseRemotePairingFields", () => {
    const url =
      "https://tunnel-123.devtunnels.ms/pair#token=pair-secret&tunnelToken=tunnel-tok-456";
    const result = parseRemotePairingFields({
      host: url,
      pairingCode: "",
    });
    expect(result).toEqual({
      host: "https://tunnel-123.devtunnels.ms",
      pairingCode: "pair-secret",
      tunnelToken: "tunnel-tok-456",
      pairingUrl: url,
    });
  });
});

describe("resolveLocalVersionStatusLabel", () => {
  const baseState: DesktopUpdateState = {
    enabled: true,
    channel: "latest",
    status: "up-to-date",
    currentVersion: "0.1.16",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    checkedAt: "2026-12-17T00:00:00.000Z",
    message: null,
    errorContext: null,
    canRetry: false,
    releaseNotes: [],
    omittedReleaseCount: 0,
  };

  it.each([
    { errorContext: "check", availableVersion: null, expected: "Could not check for updates" },
    { errorContext: "download", availableVersion: null, expected: "Update failed" },
    { errorContext: "download", availableVersion: "0.1.17", expected: "Update 0.1.17 available" },
  ] as const)("labels a failed $errorContext with $availableVersion", (row) => {
    expect(
      resolveLocalVersionStatusLabel({
        ...baseState,
        status: "error",
        errorContext: row.errorContext,
        availableVersion: row.availableVersion,
        canRetry: row.availableVersion !== null,
      }),
    ).toBe(row.expected);
  });
});
