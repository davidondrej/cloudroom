/** Current wire protocol version spoken between the host runtime and provider bridges. */
export const PROVIDER_BRIDGE_PROTOCOL_VERSION = 2 as const;

/** Delta grammar version carried by protocol v2 bridges. */
export const THREAD_DELTA_GRAMMAR_V2 = PROVIDER_BRIDGE_PROTOCOL_VERSION;

/** Additive delta grammar version introducing typed presentation and v3 shapes. */
export const THREAD_DELTA_GRAMMAR_V3 = 3 as const;
