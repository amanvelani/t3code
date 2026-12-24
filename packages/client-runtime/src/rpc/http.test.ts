import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { makeEnvironmentHttpApiGroupClient, makeEnvironmentHttpApiUrlBuilder } from "./http.ts";

const recordingClient = (requested: Array<string>) =>
  HttpClient.make((request, url) => {
    requested.push(url.toString());
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })));
  });

const metadataClient = (httpClient: HttpClient.HttpClient, httpBaseUrl: string) =>
  makeEnvironmentHttpApiGroupClient(httpBaseUrl, "metadata").pipe(
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

describe("environment HTTP API clients", () => {
  it.effect("uses the renewed tunnel token without sharing it with another origin", () =>
    Effect.gen(function* () {
      const requested: Array<{ url: string; token: string | undefined }> = [];
      const httpClient = HttpClient.make((request, url) => {
        requested.push({ url: url.toString(), token: request.headers["x-tunnel-authorization"] });
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })),
        );
      });
      for (const [url, tunnelToken] of [
        ["https://private.usw2.devtunnels.ms", "old-token"],
        ["https://private.usw2.devtunnels.ms", "renewed-token"],
        ["https://other.example.test", "renewed-token"],
      ] as const) {
        const client = yield* makeEnvironmentHttpApiGroupClient(url, "metadata", {
          tunnelToken,
        }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
        yield* Effect.ignore(client.descriptor());
      }
      expect(requested.map(({ token }) => token)).toEqual([
        "tunnel old-token",
        "tunnel renewed-token",
        undefined,
      ]);
    }),
  );

  it.effect("are reused per HTTP client and origin, and send through their own", () =>
    Effect.gen(function* () {
      const toFirst: Array<string> = [];
      const toSecond: Array<string> = [];
      const first = recordingClient(toFirst);
      const second = recordingClient(toSecond);

      const client = yield* metadataClient(first, "https://a.test/some/path");
      expect(yield* metadataClient(first, "https://a.test/")).toBe(client);

      yield* Effect.ignore((yield* metadataClient(first, "https://b.test/")).descriptor());
      yield* Effect.ignore((yield* metadataClient(second, "https://a.test/")).descriptor());
      expect(toFirst).toEqual(["https://b.test/.well-known/t3/environment"]);
      expect(toSecond).toEqual(["https://a.test/.well-known/t3/environment"]);

      expect(makeEnvironmentHttpApiUrlBuilder("https://a.test/x")).toBe(
        makeEnvironmentHttpApiUrlBuilder("https://a.test/"),
      );
      expect(makeEnvironmentHttpApiUrlBuilder("https://b.test/").metadata.descriptor()).toBe(
        "https://b.test/.well-known/t3/environment",
      );
    }),
  );
});
