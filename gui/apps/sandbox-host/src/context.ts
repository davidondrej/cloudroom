import type { Sessions } from "./admin/session.js";
import type { SignInCodes } from "./auth.js";
import type { Capacity } from "./capacity.js";
import type { Config } from "./config.js";
import type { ConfigStore } from "./config-sync.js";
import type { Driver } from "./driver/index.js";
import type { BlockLog } from "./egress/blocked.js";
import type { Policy } from "./egress/policy.js";
import type { Invites } from "./invites.js";
import type { Lifecycle } from "./lifecycle.js";
import type { LoginStore } from "./logins.js";
import type { Sandboxes } from "./sandboxes.js";
import type { Users } from "./users.js";

/** What every handler needs: the config, the users, their pending sign-in codes, the admin sessions and invites, the thread sandboxes, their sleep and removal, the awake limits, each user's synced skills, the driver, the egress allowlist and its refusals, and the uploaded logins. */
export type Host = {
  config: Config;
  users: Users;
  codes: SignInCodes;
  sessions: Sessions;
  invites: Invites;
  sandboxes: Sandboxes;
  logins: LoginStore;
  lifecycle: Lifecycle;
  capacity: Capacity;
  configs: ConfigStore;
  driver: Driver;
  policy: Policy;
  blocked: BlockLog;
};
