import type { Account, SignInCodes } from "./auth.js";
import type { Config } from "./config.js";
import type { Sandboxes } from "./sandboxes.js";

/** What every handler needs: the config, the one account, its pending sign-in codes, and the thread sandboxes. */
export type Host = {
  config: Config;
  account: Account;
  codes: SignInCodes;
  sandboxes: Sandboxes;
};
