import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { AzureCliInvocation } from "./AzureDevOpsCli.ts";

const resource = "499b84ac-1321-427f-aa17-267ca6975798";
const cloudOrganization =
  /^https:\/\/(?:dev\.azure\.com\/[a-z0-9][a-z0-9-]*|[a-z0-9][a-z0-9-]*\.visualstudio\.com)$/iu;
const connectionData = Schema.Struct({
  authenticatedUser: Schema.Struct({
    properties: Schema.Struct({ Account: Schema.Struct({ $value: Schema.String }) }),
  }),
});

export const make = Effect.fn("AzureDevOpsTenant.make")(function* (invocation: AzureCliInvocation) {
  const http = yield* HttpClient.HttpClient;
  const { process } = yield* SourceControlHost.SourceControlHost;
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const extensionDir =
    environment.AZURE_EXTENSION_DIR ||
    (environment.AZURE_CONFIG_DIR || "~/.azure") + "/cliextensions";
  // A Windows az launched from WSL otherwise inherits neither the token nor the isolated profile.
  const wsl =
    (yield* HostProcess.Platform) === "linux" &&
    /microsoft/i.test(yield* HostProcess.KernelRelease);
  const cliEnvironment = (
    directory: string,
    token: Redacted.Redacted<string>,
  ): NodeJS.ProcessEnv => ({
    ...invocation.env,
    AZURE_CONFIG_DIR: directory,
    AZURE_EXTENSION_DIR: extensionDir,
    AZURE_DEVOPS_EXT_PAT: Redacted.value(token),
    AZURE_CORE_COLLECT_TELEMETRY: "no",
    ...(wsl
      ? {
          WSLENV: [
            environment.WSLENV,
            "AZURE_CONFIG_DIR/p",
            "AZURE_EXTENSION_DIR",
            "AZURE_DEVOPS_EXT_PAT",
            "AZURE_CORE_COLLECT_TELEMETRY",
          ]
            .filter(Boolean)
            .join(":"),
        }
      : {}),
  });
  const request = (input: HttpClientRequest.HttpClientRequest) =>
    http.execute(input).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    );
  const tenants = yield* Cache.makeWith(
    (organization: string) =>
      request(HttpClientRequest.head(organization + "/")).pipe(
        Effect.timeout("4 seconds"),
        Effect.map((response) => {
          const id = response.headers["x-vss-resourcetenant"];
          return id &&
            /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(id) &&
            id !== "00000000-0000-0000-0000-000000000000"
            ? id
            : null;
        }),
        Effect.orElseSucceed(() => null),
      ),
    {
      capacity: 128,
      timeToLive: (exit) => (Exit.isSuccess(exit) && exit.value ? "1 hour" : "30 seconds"),
    },
  );

  const tokens = yield* Cache.makeWith(
    (tenant: string) =>
      process
        .run({
          operation: "AzureDevOpsCli.tenantToken",
          command: invocation.command,
          cwd: home,
          args: [
            ...invocation.args,
            "account",
            "get-access-token",
            "--tenant",
            tenant,
            "--resource",
            resource,
            "--query",
            "accessToken",
            "-o",
            "tsv",
            "--only-show-errors",
          ],
          ...(invocation.env ? { env: invocation.env } : {}),
          timeoutMs: 30_000,
          maxOutputBytes: 64 * 1024,
        })
        .pipe(
          Effect.map((result) => {
            const token = result.stdout.trim();
            return token &&
              !result.stdoutTruncated &&
              !result.stdoutInvalidUtf8 &&
              !/\s/u.test(token)
              ? Redacted.make(token)
              : null;
          }),
          Effect.orElseSucceed(() => null),
        ),
    {
      capacity: 32,
      timeToLive: (exit) => (Exit.isSuccess(exit) && exit.value ? "1 minute" : "0 seconds"),
    },
  );

  const resolve = Effect.fn("AzureDevOpsTenant.resolve")(function* (
    organization: string | undefined,
  ) {
    if (!organization || !cloudOrganization.test(organization) || environment.AZURE_DEVOPS_EXT_PAT)
      return null;
    const tenant = yield* Cache.get(tenants, organization.toLowerCase());
    if (!tenant) return null;
    const token = yield* Cache.get(tokens, tenant);
    return { tenant, token, organization };
  });

  const viewer = (organization: string, token: Redacted.Redacted<string>) =>
    request(
      HttpClientRequest.get(organization + "/_apis/connectionData").pipe(
        HttpClientRequest.bearerToken(Redacted.value(token)),
        HttpClientRequest.setHeader("accept", "application/json"),
      ),
    ).pipe(
      Effect.flatMap((response) => {
        if (response.status === 401 || response.status === 403) return Effect.succeed(null);
        if (response.status !== 200) return Effect.undefined;
        return response.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(connectionData)),
          Effect.map(
            (data) => data.authenticatedUser.properties.Account.$value.trim() || undefined,
          ),
        );
      }),
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => undefined),
    );
  return { resolve, viewer, cliEnvironment };
});
