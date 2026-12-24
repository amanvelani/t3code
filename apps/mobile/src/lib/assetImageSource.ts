import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ImageSource } from "expo-image";

import { devTunnelHeaders } from "./devTunnelHeaders";

export function assetImageSource(
  environmentId: EnvironmentId,
  resource: AssetResource,
  uri: string,
  fileRevision?: string,
): ImageSource {
  const cacheKey = assetImageCacheKey(environmentId, resource, fileRevision);
  const headers = devTunnelHeaders(uri, environmentId);
  return {
    uri,
    ...(headers ? { headers } : {}),
    ...(cacheKey === undefined ? {} : { cacheKey }),
  };
}
