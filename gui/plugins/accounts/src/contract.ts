import { defineRpcContract } from "@cloudroom/plugin-sdk";
import { z } from "zod";

const accountAgents = z.enum([
  "claude-code",
  "codex",
  "acp-cursor",
  "acp-antigravity",
]);
export type Provider = z.infer<typeof accountAgents>;
// Grok Build is Cursor renamed. Both run on the same accounts, keys, and plan, so they share Cursor's list.
export const providerSchema = accountAgents.or(
  z.literal("acp-grok").transform((): Provider => "acp-cursor"),
);
export const MAX_ACCOUNTS = 30;
export const LOCAL = "local";
export const ACCOUNTS_CHANGED = "accounts-changed";

export const usageWindowSchema = z.object({
  label: z.string(),
  usedPercent: z.number(),
  resetsAt: z.number().nullable(),
  // The model family ("fable") a row is for. Missing: the limit covers every model.
  model: z.string().nullish(),
  // When a read last confirmed this bar. 0: saved before this was kept. Missing: not tracked (added Codex accounts).
  checkedAt: z.number().nullish(),
});
export type UsageWindow = z.infer<typeof usageWindowSchema>;
// Accounts not in use are read hourly, so a bar older than this wasn't confirmed by its last read. Usage only rises
// until a reset, so an old bar is a floor: the page greys it out instead of hiding it.
export const USAGE_STALE_MS = 90 * 60_000;

export const accountViewSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  email: z.string().nullable(),
  plan: z.string().nullable(),
  inUse: z.boolean(),
  limitedUntil: z.number().nullable(),
  error: z.string().nullable(),
  credits: z.object({ detail: z.string().nullable() }).nullable(),
  windows: z.array(usageWindowSchema),
  // The Mac's own Claude login while Cloud is on another account: Use first asks for one approval for Cloud.
  needsSignIn: z.boolean(),
  // A Claude account added before full logins: it runs on its one-year token, without claude.ai connectors.
  limitedLogin: z.boolean(),
  // Its login failed or was rejected: only a new sign-in fixes it. A passing error is not this.
  signedOut: z.boolean(),
  // A Local turn on it would fail at once: as `signedOut`, minus a rejected one-year token while its full login renews.
  localSignedOut: z.boolean(),
  // Claude only, a warning that never stops a turn: an account saved before organizations whose token is a confirmed
  // organization under another email (#748).
  otherAccount: z.boolean().optional(),
  // Can switch Claude threads on remote paired machines via its saved one-year token.
  remoteReady: z.boolean().optional(),
});
export type AccountView = z.infer<typeof accountViewSchema>;

const target = z.object({ provider: providerSchema, id: z.string().min(1) });
// Where an account was picked, for telemetry: Settings → Agents → Accounts, the usage box, or a plan-limit card.
export const switchWhereSchema = z.enum(["settings", "usage_box", "limit_card"]);
export type SwitchWhere = z.infer<typeof switchWhereSchema>;
const ok = z.null();
const poll = z.object({ sessionId: z.string() });
const polled = z.object({
  status: z.enum(["pending", "complete", "error"]),
  message: z.string().nullable(),
  // Claude's second sign-in, for the one-year token Cloud uses.
  authorizeUrl: z.string().nullish(),
});

export const accountsRpcContract = defineRpcContract({
  "accounts.list": {
    input: z.object({
      provider: providerSchema,
      // Settings checks never send a Claude message, even on a manual refresh.
      check: z.enum(["stale", "manual"]).optional(),
      refresh: z.boolean().optional(),
      skipLocal: z.boolean().optional(),
    }),
    output: z.array(accountViewSchema),
  },
  "accounts.use": {
    // `cloud` waits until Cloud is on the account too, and fails if it isn't. `threadId` is the thread it was picked
    // from, at its plan limit: it continues with every other thread that limit stopped (ADR 20261107-082836).
    input: target.extend({
      cloud: z.boolean().optional(),
      threadId: z.string().min(1).optional(),
      where: switchWhereSchema.optional(),
    }),
    output: ok,
  },
  "accounts.move": {
    input: target.extend({ direction: z.enum(["up", "down"]) }),
    output: ok,
  },
  "accounts.remove": { input: target, output: ok },
  // Disconnect in Settings → Agents → Harness removes every added account first (ADR 0327).
  "accounts.clear": { input: z.object({ provider: providerSchema }), output: ok },
  "accounts.rename": {
    input: target.extend({ name: z.string().max(60) }),
    output: ok,
  },
  // `mac` only approves the Mac's own login for Cloud (one-year token); `id` signs an added account in again.
  // Returns at once so slow local starts never hit Connect's 30 s relay timeout; `claude.poll` delivers `authorizeUrl`.
  "claude.start": {
    input: z
      .object({ mac: z.boolean().optional(), id: z.string().optional() })
      .nullable(),
    output: z.object({ sessionId: z.string(), authorizeUrl: z.string().nullable() }),
  },
  "codex.start": {
    input: z.null(),
    output: z.object({
      sessionId: z.string(),
      verificationUri: z.string(),
      userCode: z.string(),
      expiresAt: z.number(),
    }),
  },
  // Cursor accounts are added with a user API key from cursor.com/dashboard.
  "cursor.add": { input: z.object({ apiKey: z.string().max(4096) }), output: ok },
  // Antigravity accounts sign in with Google: open the link, then paste the code Google shows. `mac` signs in this
  // computer's own login, as the agent's Log in does, instead of adding an account. `cloud` with `mac` approves this
  // computer's login for Cloud once, matching Claude Code's "Approve for Cloud".
  "antigravity.start": {
    input: z.object({ mac: z.boolean().optional(), cloud: z.boolean().optional() }).nullable(),
    output: z.object({ sessionId: z.string(), authorizeUrl: z.string() }),
  },
  "antigravity.complete": {
    input: poll.extend({ code: z.string().max(4096) }),
    output: ok,
  },
  "antigravity.cancel": { input: poll, output: ok },
  "antigravity.logout": { input: z.null(), output: ok },
  "claude.poll": { input: poll, output: polled },
  "codex.poll": { input: poll, output: polled },
});
