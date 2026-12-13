import * as HttpEffect from "effect/http/HttpEffect";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { NodeHttpServer } from "@effect/platform-node";
import { GuestShareId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import { HttpClient, HttpRouter, HttpServerResponse } from "effect/http";
import { layerTest } from "./GuestShareService.testkit.ts";
import { guestRoutes, serveGuestRoutes, makeApproval } from "./GuestTunnel.ts";

it.effect("requires the host code and spends the invitation and browser ticket once", () =>
  Effect.gen(function* () {
    const gate = yield* makeApproval("invite", "browser", "code");
    assert.isFalse(yield* gate.approve("code"));
    assert.isFalse(yield* gate.request("invalid"));
    assert.isTrue(yield* gate.request("invite"));
    assert.isFalse(yield* gate.request("invite"));
    assert.isFalse(yield* gate.approve("wrong"));
    assert.equal(yield* gate.claim("browser"), "waiting");
    assert.isTrue(yield* gate.approve("code"));
    assert.equal(yield* gate.claim("other"), "closed");
    const claims = yield* Effect.all([gate.claim("browser"), gate.claim("browser")], {
      concurrency: "unbounded",
    });
    assert.sameMembers(claims, ["approved", "spent"]);
  }),
);
it.effect("denial invalidates even an approved but unclaimed ticket", () =>
  Effect.gen(function* () {
    const gate = yield* makeApproval("invite", "browser", "code");
    yield* gate.request("invite");
    yield* gate.approve("code");
    yield* gate.close;
    assert.equal(yield* gate.claim("browser"), "closed");
    assert.isFalse(yield* gate.request("invite"));
  }),
);

it.live("never mounts the main router on the guest port or the guest gate on the main router", () =>
  Effect.gen(function* () {
    const main = yield* Layer.build(HttpRouter.layer);
    const router = Context.get(main, HttpRouter.HttpRouter);
    yield* router.add("GET", "/private", HttpServerResponse.empty({ status: 204 }));
    const { routes } = yield* guestRoutes(GuestShareId.make("demo"), "private-invite", true);
    yield* serveGuestRoutes(routes).pipe(Effect.provide(main));
    const client = yield* HttpClient.HttpClient;
    assert.equal((yield* client.get("/join")).status, 200);
    assert.equal((yield* client.get("/private")).status, 404);
    assert.equal((yield* client.post("/api/guest/redeem")).status, 404);
    assert.equal((yield* client.post("/request")).status, 403);
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- HttpRouter.asHttpEffect exposes unknown until the HTTP boundary maps route misses to 404.
    const mainHandler = HttpEffect.toWebHandler(router.asHttpEffect());
    assert.equal(
      (yield* Effect.promise(() => mainHandler(new Request("http://localhost/private")))).status,
      204,
    );
    assert.equal(
      (yield* Effect.promise(() =>
        mainHandler(new Request("http://localhost/request", { method: "POST" })),
      )).status,
      404,
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(layerTest.pipe(Layer.provideMerge(NodeHttpServer.layerTest))),
  ),
);
