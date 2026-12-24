import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { makeInMemoryStorage } from "../../testkit/FakePlatform.ts";
import { BearerConnectionCredential } from "./catalog.ts";
import * as CredentialStore from "./credentialStore.ts";
import { BearerConnectionTarget, type PreparedConnection } from "./model.ts";
import { renewDevTunnelAccess } from "./devTunnelRenewal.ts";

const target = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("machine-a"),
  connectionId: "machine-a-tunnel",
  label: "A",
});
const token = `eyJhbGciOiJSUzI1NiJ9.${btoa('{"exp":1800}')}.signature`;
const prepared: PreparedConnection = {
  environmentId: target.environmentId,
  label: "A",
  target,
  httpBaseUrl: "https://a.usw2.devtunnels.ms",
  socketUrl: "wss://a.usw2.devtunnels.ms/ws",
  httpAuthorization: { _tag: "Bearer", token: "t3-a" },
  tunnelToken: token,
};
const other = new BearerConnectionCredential({ token: "t3-b", tunnelToken: "tunnel-b" });
const store = Layer.suspend(() => {
  const storage = makeInMemoryStorage();
  storage.credentials.set(
    target.connectionId,
    new BearerConnectionCredential({ token: "t3-a", tunnelToken: token }),
  );
  storage.credentials.set("machine-b-tunnel", other);
  return storage.makeLayer();
});
const renewed = { token: "renewed-a", expiresAtEpochMs: 86_400_000 };

describe("Dev Tunnel credential renewal", () => {
  it.effect(
    "recovers from a failed request and a stalled request without disturbing other routes",
    () =>
      Effect.gen(function* () {
        const credentials = yield* CredentialStore.ConnectionCredentialStore;
        let attempts = 0;
        const fiber = yield* renewDevTunnelAccess({
          prepared,
          issueToken: () => {
            attempts++;
            if (attempts === 1) return Effect.fail("temporarily unavailable");
            if (attempts === 2) return Effect.never;
            return Effect.succeed(renewed);
          },
        }).pipe(Effect.result, Effect.forkScoped);
        yield* TestClock.adjust("30 seconds");
        expect(attempts).toBe(1);
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("5 minutes");
        expect(fiber.pollUnsafe()).toMatchObject({
          _tag: "Success",
          value: { _tag: "Failure", failure: { reason: "transport", hop: "tunnel" } },
        });
        expect(Option.getOrNull(yield* credentials.get(target.connectionId))).toMatchObject({
          token: "t3-a",
          tunnelToken: "renewed-a",
        });
        expect(yield* credentials.get("machine-b-tunnel")).toEqual(Option.some(other));
      }).pipe(Effect.provide(store)),
  );

  it.effect("stops retrying when the route is paired again", () =>
    Effect.gen(function* () {
      const credentials = yield* CredentialStore.ConnectionCredentialStore;
      let attempts = 0;
      const fiber = yield* renewDevTunnelAccess({
        prepared,
        issueToken: () => {
          attempts++;
          return Effect.fail("temporarily unavailable");
        },
      }).pipe(Effect.forkScoped);
      yield* TestClock.adjust("30 seconds");
      yield* credentials.put(target.connectionId, other);
      yield* TestClock.adjust("1 hour");
      expect(attempts).toBe(1);
      expect(fiber.pollUnsafe()).toBeUndefined();
      expect(yield* credentials.get(target.connectionId)).toEqual(Option.some(other));
    }).pipe(Effect.provide(store)),
  );

  it.effect("does not restore a credential removed while renewal is in flight", () =>
    Effect.gen(function* () {
      const credentials = yield* CredentialStore.ConnectionCredentialStore;
      const fiber = yield* renewDevTunnelAccess({
        prepared,
        issueToken: () => credentials.remove(target.connectionId).pipe(Effect.as(renewed)),
      }).pipe(Effect.forkScoped);
      yield* TestClock.adjust("1 hour");
      expect(fiber.pollUnsafe()).toBeUndefined();
      expect(yield* credentials.get(target.connectionId)).toEqual(Option.none());
    }).pipe(Effect.provide(store)),
  );

  it.effect("ends retries at expiry without closing the existing session", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const fiber = yield* renewDevTunnelAccess({
        prepared,
        issueToken: () => {
          attempts++;
          return Effect.fail("temporarily unavailable");
        },
      }).pipe(Effect.forkScoped);
      yield* TestClock.adjust("30 minutes");
      const atExpiry = attempts;
      expect(atExpiry).toBeGreaterThan(1);
      yield* TestClock.adjust("1 hour");
      expect(attempts).toBe(atExpiry);
      expect(fiber.pollUnsafe()).toBeUndefined();
    }).pipe(Effect.provide(store)),
  );

  it.effect("renews a day-long credential before an overnight disconnect", () =>
    Effect.gen(function* () {
      const credentials = yield* CredentialStore.ConnectionCredentialStore;
      const tunnelToken = `header.${btoa('{"exp":86400}')}.signature`;
      yield* credentials.put(
        target.connectionId,
        new BearerConnectionCredential({ token: "t3-a", tunnelToken }),
      );
      let requests = 0;
      yield* renewDevTunnelAccess({
        prepared: { ...prepared, tunnelToken },
        issueToken: () => {
          requests++;
          return Effect.succeed({ ...renewed, expiresAtEpochMs: 30 * 3_600_000 });
        },
      }).pipe(Effect.result, Effect.forkScoped);
      yield* TestClock.adjust("5 hours");
      expect(requests).toBe(0);
      yield* TestClock.adjust("1 hour");
      expect(requests).toBe(1);
    }).pipe(Effect.provide(store)),
  );
});
