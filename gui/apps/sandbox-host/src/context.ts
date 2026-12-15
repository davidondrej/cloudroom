import type { Account, SignInCodes } from "./auth.js";
import type { Config } from "./config.js";
import type { Lifecycle } from "./lifecycle.js";
import type { Logins } from "./logins.js";
import type { Sandboxes } from "./sandboxes.js";

/** What every handler needs: the config, the one account, its pending sign-in codes, the thread sandboxes, their sleep and removal, and the uploaded logins. */
export type Host = {
  config: Config;
  account: Account;
  codes: SignInCodes;
  sandboxes: Sandboxes;
  logins: Logins;
  lifecycle: Lifecycle;
};
