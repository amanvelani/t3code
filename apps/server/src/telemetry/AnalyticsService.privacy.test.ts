import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("AnalyticsService test", (it) => {
  it.effect("does not identify or send events even with saved and environment opt-in", () =>
    Effect.gen(function* () {
      const serverConfigLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-telemetry-disabled-",
      });
      const telemetryLayer = AnalyticsService.layer.pipe(
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provideMerge(serverConfigLayer),
        Layer.provide(ServerSettings.layerTest({ telemetryTier: "full" })),
      );
      const configLayer = ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          T3CODE_TELEMETRY_ENABLED: true,
          T3CODE_TELEMETRY_HOST: "http://localhost",
        }),
      );
      const runtimeLayer = telemetryLayer.pipe(
        Layer.provide(configLayer),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostProcess.Architecture, "arm64"),
            Layer.succeed(HostProcess.Environment, { T3CODE_TELEMETRY_TIER: "full" }),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("Disabled analytics attempted an HTTP request")),
            ),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const analytics = yield* AnalyticsService.AnalyticsService;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;

        const status = yield* analytics.status;
        assert.equal(status.effectiveTier, "off");
        assert.equal(status.lockedBy, "environment");
        assert.equal(
          (yield* analytics.setTier({ tier: "full", raise: true }).pipe(Effect.flip))._tag,
          "TelemetryLockedError",
        );
        assert.isFalse(yield* analytics.record("feature.used", { feature: "terminal.open" }));
        yield* analytics.flush;

        assert.isFalse(yield* fileSystem.exists(serverConfig.anonymousIdPath));
      }).pipe(Effect.provide(runtimeLayer));
    }),
  );
});
