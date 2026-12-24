import * as Schema from "effect/Schema";

const VscodeTunnelProvider = Schema.Literals(["microsoft", "github"]);

export const VscodeTunnelInput = Schema.Struct({
  action: Schema.Literals(["status", "setup", "repair", "disable", "poll", "cancel"]),
  provider: Schema.optionalKey(VscodeTunnelProvider),
  requestId: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
});
export type VscodeTunnelInput = typeof VscodeTunnelInput.Type;

export const VscodeTunnelState = Schema.Struct({
  status: Schema.Literals(["missing", "inactive", "starting", "login", "connected", "failed"]),
  name: Schema.NullOr(Schema.String),
  serviceInstalled: Schema.Boolean,
  managed: Schema.Boolean,
  code: Schema.optionalKey(Schema.String),
  provider: Schema.optionalKey(VscodeTunnelProvider),
  error: Schema.optionalKey(Schema.String),
});
export type VscodeTunnelState = typeof VscodeTunnelState.Type;
