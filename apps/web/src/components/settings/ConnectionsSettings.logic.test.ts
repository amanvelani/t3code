import { describe, expect, it } from "vite-plus/test";
import {
  isServerNetworkAccessible,
  parsePairingUrlFields,
  parseRemotePairingFields,
  resolveCurrentOriginPairingUrl,
  selectQrEndpointOption,
  togglePairingScopeSelection,
} from "./ConnectionsSettings.logic";

describe("togglePairingScopeSelection", () => {
  it.each([
    {
      label: "adds terminal:read when terminal:operate is selected",
      current: ["orchestration:read"],
      scope: "terminal:operate",
      checked: true,
      expected: ["orchestration:read", "terminal:operate", "terminal:read"],
    },
    {
      label: "drops terminal:operate when terminal:read is cleared",
      current: ["terminal:read", "terminal:operate", "relay:read"],
      scope: "terminal:read",
      checked: false,
      expected: ["relay:read"],
    },
    {
      label: "toggles unrelated scopes on their own",
      current: ["terminal:read"],
      scope: "filesystem:read",
      checked: true,
      expected: ["terminal:read", "filesystem:read"],
    },
  ] as const)("$label", ({ current, scope, checked, expected }) => {
    expect(togglePairingScopeSelection(current, scope, checked)).toEqual(expected);
  });
});

describe("resolveCurrentOriginPairingUrl", () => {
  it.each([
    ["t3code://app/settings/connections", null],
    ["http://127.0.0.1:3774/settings", null],
    ["http://t3.localhost:3773/settings/connections", null],
    ["http://t3.localhost.:3773/settings", null],
    ["https://host.example.ts.net/settings", "https://host.example.ts.net/pair#token=abc"],
  ])("from %s", (href, expected) => {
    expect(resolveCurrentOriginPairingUrl("abc", href)).toBe(expected);
  });
});

describe("selectQrEndpointOption", () => {
  const options = [
    {
      id: "desktop-loopback:4780",
      preferenceKey: "desktop-core:loopback:http",
      qrShareable: false,
    },
    {
      id: "tailscale-ip:http://100.84.12.7:4780",
      preferenceKey: "tailscale:ip:http",
      qrShareable: true,
    },
    {
      id: "tailscale-ip:http://100.84.12.8:4780",
      preferenceKey: "tailscale:ip:http",
      qrShareable: true,
    },
    {
      id: "desktop-lan:http://192.168.1.42:4780",
      preferenceKey: "desktop-core:lan:http",
      qrShareable: true,
    },
  ];

  it("skips non-QR-shareable options in the fallback so the panel never opens on loopback", () => {
    expect(selectQrEndpointOption(options, "tailscale-ip:gone", "nope")?.id).toBe(
      "tailscale-ip:http://100.84.12.7:4780",
    );
  });
});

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
