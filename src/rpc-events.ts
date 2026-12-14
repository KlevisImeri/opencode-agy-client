/** RPC identity, event names, and payload limits shared by the server plugin and every UI client. */
export const AGY_RPC_ID = "agy-client" as const;

/** Minimum length accepted for a user-supplied Quota Bridge token. */
export const QUOTA_BRIDGE_TOKEN_MIN_LENGTH = 32;

export const AGY_RPC_EVENT_TYPES = {
  quotaUpdated: `rpc.${AGY_RPC_ID}.quota_updated`,
  stateChanged: `rpc.${AGY_RPC_ID}.state_changed`,
  sessionReset: `rpc.${AGY_RPC_ID}.session_reset`,
  settingsChanged: `rpc.${AGY_RPC_ID}.settings_changed`,
} as const;
