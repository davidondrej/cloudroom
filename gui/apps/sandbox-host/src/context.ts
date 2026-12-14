import type { Account, SignInCodes } from "./auth.js";
import type { Config } from "./config.js";

/** What every handler needs: the config, the one account, and its pending sign-in codes. */
export type Host = { config: Config; account: Account; codes: SignInCodes };
