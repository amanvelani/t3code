import {
  DesktopVscodeTunnelExtensionInputSchema,
  DesktopVscodeTunnelExtensionResultSchema,
} from "@t3tools/contracts/ipc";

import { checkVscodeTunnelExtension } from "../../app/DesktopVscodeTunnelExtension.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const vscodeTunnelExtension = makeIpcMethod({
  channel: IpcChannels.VSCODE_TUNNEL_EXTENSION_CHANNEL,
  payload: DesktopVscodeTunnelExtensionInputSchema,
  result: DesktopVscodeTunnelExtensionResultSchema,
  handler: checkVscodeTunnelExtension,
});
