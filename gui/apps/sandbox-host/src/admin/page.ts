// Server-rendered HTML for /admin and the invite page. No scripts: every action is a form.
import { escape } from "../html.js";
import type { Blocked } from "../egress/blocked.js";
import type { SandboxRecord } from "../sandboxes.js";
import type { User } from "../users.js";
import { can, isStaff } from "./policy.js";
import type { Notice } from "./session.js";

const hidden = (name: string, value: string) =>
  `<input type="hidden" name="${name}" value="${escape(value)}">`;

const message = (error?: string) =>
  error ? `<p class="error">${escape(error)}</p>` : "";

export function loginPage(error?: string, email = ""): string {
  return `<h1>Cloudroom host admin</h1>
${message(error)}
<form method="post" action="/admin/login">
<input type="email" name="email" value="${escape(email)}" autocomplete="username" placeholder="Email" ${email ? "" : "autofocus "}required>
<input type="password" name="password" autocomplete="current-password" placeholder="Password" ${email ? "autofocus " : ""}required>
<button type="submit">Sign in</button>
</form>`;
}

export function invitePage(email: string, error?: string): string {
  return `<h1>Set your password</h1>
<p class="muted">${escape(email)}</p>
${message(error)}
<form method="post">
<input type="password" name="password" autocomplete="new-password" placeholder="Password (at least 8 characters)" minlength="8" autofocus required>
<input type="password" name="confirm" autocomplete="new-password" placeholder="Confirm password" minlength="8" required>
<button type="submit">Set password</button>
</form>`;
}

export const inviteDone = (email: string) =>
  `<h1>Your password is set</h1>
<p>Sign in from the Cloudroom app with <strong>${escape(email)}</strong>.</p>`;

export const inviteInvalid = () =>
  `<h1>Invite not valid</h1>
<p>This invite link is not valid. Ask for a new one.</p>`;

export type Dashboard = {
  actor: User;
  csrf: string;
  users: User[];
  awake: (userId: string) => number;
  /** The awake limit that applies to a user. */
  cap: (user: User) => number;
  /** Awake sandboxes across all users, and the most the host holds. */
  total: number;
  globalCap: number;
  /** True when `network` is set: sandboxes are isolated and the allowlist applies. */
  isolated: boolean;
  /** Names of the read-only folders new sandboxes see at /shared/<name>. */
  shares: string[];
  baseline: string[];
  /** The hosts a user's sandboxes were refused, newest first. */
  blocked: (
    userId: string,
  ) => { host: string; count: number; reason: Blocked["reason"] }[];
  /** Sandboxes made before isolation, still unrestricted. */
  legacy: SandboxRecord[];
  notice?: Notice | undefined;
  /** An error to show, for a refused action. */
  error?: string | undefined;
};

function status(user: User): string {
  if (user.disabled) return "Disabled";
  return user.passwordHash ? "Active" : "Invited";
}

function button(
  csrf: string,
  userId: string,
  op: string,
  label: string,
  kind = "secondary",
  extra = "",
): string {
  return `<form method="post" action="/admin/users/${escape(userId)}">${hidden("csrf", csrf)}${hidden("op", op)}${extra}<button class="${kind} small" type="submit">${escape(label)}</button></form>`;
}

function actions(actor: User, target: User, csrf: string): string {
  const out: string[] = [];
  if (can(actor, "promote", target))
    out.push(button(csrf, target.id, "promote", "Make admin"));
  if (can(actor, "demote", target))
    out.push(button(csrf, target.id, "demote", "Remove admin"));
  if (can(actor, "invite", target)) {
    out.push(
      button(
        csrf,
        target.id,
        "invite",
        target.passwordHash ? "Reset password link" : "New invite link",
      ),
    );
  }
  if (target.disabled && can(actor, "enable", target))
    out.push(button(csrf, target.id, "enable", "Enable"));
  if (!target.disabled && can(actor, "disable", target))
    out.push(button(csrf, target.id, "disable", "Disable"));
  if (can(actor, "delete", target)) {
    out.push(
      button(
        csrf,
        target.id,
        "delete",
        "Delete",
        "danger",
        `<label><input type="checkbox" name="confirm" value="1" required> Delete its sandboxes and logins</label>`,
      ),
    );
  }
  if (can(actor, "set-cap", target)) {
    out.push(
      button(
        csrf,
        target.id,
        "cap",
        "Set cap",
        "secondary",
        `<input type="number" name="cap" min="0" max="10" step="1" value="${target.awakeCap ?? ""}" placeholder="default" aria-label="Awake cap for ${escape(target.email)}">`,
      ),
    );
  }
  return `<div class="actions">${out.join("")}</div>`;
}

function noticeHtml(notice?: Notice, error?: string): string {
  const parts: string[] = [];
  if (error)
    parts.push(`<div class="notice error"><p>${escape(error)}</p></div>`);
  if (notice) {
    parts.push(
      `<div class="notice ${notice.kind}"><p>${escape(notice.text)}</p>${
        notice.link
          ? `<p>Send this link once. It is not shown again.</p><p><code>${escape(notice.link)}</code></p>`
          : ""
      }</div>`,
    );
  }
  return parts.join("");
}

function usersTable(view: Dashboard): string {
  const rows = view.users
    .map(
      (user) => `<tr>
<td data-label="Email">${escape(user.email)}</td>
<td data-label="Role">${user.role}</td>
<td data-label="Status">${status(user)}</td>
<td data-label="Awake">${view.awake(user.id)} / ${view.cap(user)}</td>
<td>${actions(view.actor, user, view.csrf)}</td>
</tr>`,
    )
    .join("\n");
  return `<h2>Users</h2>
<p class="muted">Awake sandboxes: ${view.total} of ${view.globalCap} the host can hold.</p>
<table>
<thead><tr><th>Email</th><th>Role</th><th>Status</th><th>Awake</th><th></th></tr></thead>
<tbody>
${rows}
</tbody>
</table>`;
}

/** Where the shared folders are, so people know where to look. Read-only. */
function sharedFolders(view: Dashboard): string {
  const items = view.shares
    .map(
      (name) =>
        `<li><code>${escape(name)}</code> at <code>/shared/${escape(name)}</code></li>`,
    )
    .join("\n");
  return `<h2>Shared folders</h2>
<p class="muted">Every new sandbox sees these read-only. Existing threads see them after their sandbox is removed and made again.</p>
<ul>
${items}
</ul>`;
}

const REASONS: Record<Blocked["reason"], string> = {
  "not-listed": "not on the list",
  private: "resolves to a private address",
  port: "not port 443 or 80",
  invalid: "not a site name",
};

/** Each person's own sites and what their sandboxes were refused. A user sees only their own. */
function sites(view: Dashboard): string {
  const { actor, csrf } = view;
  const editable = view.users.filter((user) => can(actor, "set-domains", user));
  const blocks = editable.map((user) => {
    const refused = view.blocked(user.id);
    const list = refused.length
      ? `<table>
<thead><tr><th>Refused site</th><th>Times</th><th>Why</th><th></th></tr></thead>
<tbody>
${refused
  .map(
    (entry) => `<tr>
<td data-label="Site">${escape(entry.host)}</td>
<td data-label="Times">${entry.count}</td>
<td data-label="Why">${REASONS[entry.reason]}</td>
<td>${entry.reason === "not-listed" ? button(csrf, user.id, "allow", "Allow", "secondary", hidden("host", entry.host)) : ""}</td>
</tr>`,
  )
  .join("\n")}
</tbody>
</table>`
      : `<p class="muted">Nothing refused lately.</p>`;
    return `<h3>${escape(user.email)}</h3>
<form method="post" action="/admin/users/${escape(user.id)}">
${hidden("csrf", csrf)}${hidden("op", "domains")}
<textarea name="domains" rows="4" aria-label="Extra sites for ${escape(user.email)}" placeholder="One site per line, like example.com or *.example.com">${escape(user.extraDomains.join("\n"))}</textarea>
<button type="submit" class="small">Save sites</button>
</form>
${can(actor, "set-tailnet", user) ? tailnetForm(user, csrf) : ""}
<h4>Recently refused</h4>
${list}`;
  });
  return `<h2>Allowed sites</h2>
<p class="muted">Sandboxes reach the baseline sites below plus the sites listed here. A name starting with *. covers its subdomains.</p>
${blocks.join("\n")}`;
}

/** Staff only: a site here may resolve to a tailnet address, which reaches machines on your tailnet. */
function tailnetForm(user: User, csrf: string): string {
  return `<form method="post" action="/admin/users/${escape(user.id)}">
${hidden("csrf", csrf)}${hidden("op", "tailnet")}
<label>Tailnet sites for ${escape(user.email)} <span class="muted">(staff only: these may reach machines on your tailnet)</span></label>
<textarea name="tailnet" rows="2" aria-label="Tailnet sites for ${escape(user.email)}" placeholder="One site per line, like nas.example.ts.net">${escape(user.tailnetDomains.join("\n"))}</textarea>
<button type="submit" class="small">Save tailnet sites</button>
</form>`;
}

function baselineSection(view: Dashboard): string {
  return `<h2>Baseline sites</h2>
<p class="muted">Every user's sandboxes can reach these.</p>
<form method="post" action="/admin/baseline">
${hidden("csrf", view.csrf)}
<textarea name="baseline" rows="10" aria-label="Baseline sites">${escape(view.baseline.join("\n"))}</textarea>
<button type="submit" class="small">Save baseline</button>
</form>`;
}

function legacySection(view: Dashboard): string {
  const { actor, csrf, users } = view;
  const rows = view.legacy.map((record) => {
    const owner = users.find((user) => user.id === record.owner);
    return `<tr>
<td data-label="User">${escape(owner?.email ?? record.owner)}</td>
<td data-label="Thread">${escape(record.thread)}</td>
<td data-label="Network">unrestricted (made before isolation)</td>
<td>${can(actor, "remove-legacy") ? button(csrf, record.owner, "remove-sandbox", "Remove", "danger", hidden("thread", record.thread)) : ""}</td>
</tr>`;
  });
  return `<h2>Unrestricted sandboxes</h2>
<table>
<thead><tr><th>User</th><th>Thread</th><th>Network</th><th></th></tr></thead>
<tbody>
${rows.join("\n")}
</tbody>
</table>`;
}

function addUser(view: Dashboard): string {
  const { actor, csrf } = view;
  return `<h2>Add user</h2>
<form method="post" action="/admin/users" class="grid">
${hidden("csrf", csrf)}
<div><input type="email" name="email" placeholder="Email" required></div>
<div><select name="role" aria-label="Role"><option value="user">User</option>${isStaff(actor) ? '<option value="admin">Admin</option>' : ""}</select></div>
<div><button type="submit">Create and make invite link</button></div>
</form>`;
}

function password(csrf: string): string {
  return `<h2>Change my password</h2>
<form method="post" action="/admin/password" class="grid">
${hidden("csrf", csrf)}
<div><input type="password" name="current" autocomplete="current-password" placeholder="Current password" required></div>
<div><input type="password" name="password" autocomplete="new-password" placeholder="New password" minlength="8" required></div>
<div><input type="password" name="confirm" autocomplete="new-password" placeholder="Confirm new password" minlength="8" required></div>
<div><button type="submit">Change password</button></div>
</form>`;
}

export function dashboardPage(view: Dashboard): string {
  const { actor, csrf } = view;
  const all = can(actor, "view-all");
  return `<header class="bar">
<h1>Cloudroom host</h1>
<form method="post" action="/admin/logout">${hidden("csrf", csrf)}<span class="muted">${escape(actor.email)} (${actor.role})</span> <button class="secondary small" type="submit">Sign out</button></form>
</header>
${noticeHtml(view.notice, view.error)}
${all ? usersTable(view) : ""}
${can(actor, "create") ? addUser(view) : ""}
${view.shares.length ? sharedFolders(view) : ""}
${view.isolated ? sites(view) : ""}
${view.isolated && can(actor, "set-baseline") ? baselineSection(view) : ""}
${view.isolated && all && view.legacy.length ? legacySection(view) : ""}
${password(csrf)}`;
}
