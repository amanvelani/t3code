import { expect, it, vi } from "vite-plus/test";
import * as OtlpTracer from "effect/observability/OtlpTracer";
import * as Layer from "effect/Layer";
import * as ClientTracer from "./clientTracer";
import { configureClientTracing } from "./clientTracing";

vi.mock("effect/observability/OtlpTracer", { spy: true });

vi.mock("../environments/primary", () => ({
  resolvePrimaryEnvironmentHttpUrl: () =>
    "https://remote-server.example/api/observability/v1/traces",
}));
vi.mock("../environments/primary/httpLayer", () => ({ layer: Layer.empty }));
vi.mock("../env", () => ({ isElectron: false }));
vi.mock("~/branding", () => ({ APP_VERSION: "test" }));

it("does not create a browser exporter when network telemetry is disabled", async () => {
  await configureClientTracing();
  expect(OtlpTracer.make).not.toHaveBeenCalled();
  expect(ClientTracer.hasDelegate()).toBe(false);
});
