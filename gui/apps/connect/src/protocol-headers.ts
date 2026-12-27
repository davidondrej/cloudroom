export const TUNNEL_TARGET_HEADER = "x-room-tunnel-target";
export const LEGACY_TUNNEL_TARGET_HEADER = "x-bb-tunnel-target";
export const TUNNEL_SESSION_HEADER = "x-room-tunnel-session";
export const LEGACY_TUNNEL_SESSION_HEADER = "x-bb-tunnel-session";
export const TUNNEL_MACHINE_HEADER = "x-cloudroom-tunnel-machine";
export const MACHINE_CREDENTIAL_HEADER = "x-room-connect-machine";
export const LEGACY_MACHINE_CREDENTIAL_HEADER = "x-bb-connect-machine";
export const GATE_AUTH_HEADER = "x-room-gate-auth";
export const LEGACY_GATE_AUTH_HEADER = "x-bb-gate-auth";
export const GATE_MACHINE_ID_HEADER = "x-room-gate-machine-id";
export const LEGACY_GATE_MACHINE_ID_HEADER = "x-bb-gate-machine-id";
export const SESSION_COOKIE = "__Host-cloudroom";
export const PHONE_SESSION_HEADER = "x-cloudroom-phone-session";
export const TUNNEL_VPS_HEADER = "x-cloudroom-tunnel-vps";
/** Set only by the relay on its own "threads changed" request to a Mac (#237); removed from every visitor request. */
export const RELAY_SIGNAL_HEADER = "x-cloudroom-relay";
/** The relay's signed word to the website on whose phone a `/__cloud/*` request is (`vouch` in worker.ts). */
export const PHONE_USER_HEADER = "x-cloudroom-phone-user";
/** The phone's country, for the website's geo block: it only sees the relay's own servers. */
export const PHONE_COUNTRY_HEADER = "x-cloudroom-phone-country";
/** Returned on 401 when the presented session was explicitly signed out, so Mac-to-Mac viewers stop auto-renewing. */
export const SESSION_REVOKED_HEADER = "x-cloudroom-session-revoked";
