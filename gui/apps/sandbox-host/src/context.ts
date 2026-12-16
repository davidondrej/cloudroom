import type { SignInCodes } from "./auth.js";
import type { Config } from "./config.js";
import type { Lifecycle } from "./lifecycle.js";
import type { LoginStore } from "./logins.js";
import type { Sandboxes } from "./sandboxes.js";
import type { Users } from "./users.js";

/** What every handler needs: the config, the users, their pending sign-in codes, the thread sandboxes, their sleep and removal, and the uploaded logins. */
export type Host = {
  config: Config;
  users: Users;
  codes: SignInCodes;
  sandboxes: Sandboxes;
  logins: LoginStore;
  lifecycle: Lifecycle;
};
