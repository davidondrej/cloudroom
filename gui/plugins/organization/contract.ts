import { defineRpcContract } from "@cloudroom/plugin-sdk";
import { z } from "zod";

// The website's answers (web/lib/org.ts) and the RPC between this plugin's page and its server.
export const STATE_CHANNEL = "state";

export const stateSchema = z.object({
  account: z.string().optional(),
  org: z.object({
    name: z.string(), role: z.enum(["admin", "member"]), repos: z.array(z.string()), instructions: z.string(), repo_rules: z.record(z.string(), z.string()).default({}),
    member_view: z.enum(["none", "shared", "all"]).default("shared"), admins_see_locked: z.boolean().default(true),
  }).nullable(),
  // `admins`: who runs the team, by full email. Its name is anyone's to pick, since anyone can buy a team (security fix,
  // 2026-12-20). The website sends invites only to apps that ask with `showsAdmins` (server.ts). Older websites send
  // none, and server.ts never offers an invite without them.
  invites: z.array(z.object({ orgId: z.string(), name: z.string(), admins: z.array(z.string()).default([]) })),
  mine: z.array(z.object({ thread: z.string(), shared: z.boolean(), locked: z.boolean().default(false) })),
  taken: z.array(z.string()),
  // Threads in a named Cloud environment: never the team's, so no sharing check or lock (#5059). Older websites send none.
  excluded: z.array(z.string()).default([]),
  // The team's setup script while this member hasn't answered it (web/lib/org-script.ts). Older websites send none.
  script: z.object({ id: z.string(), text: z.string(), approved: z.string().nullable(), by: z.string().nullable() }).nullable().default(null),
  recheck_ms: z.number().int().positive(),
});
export type OrgState = z.infer<typeof stateSchema>;
export type TeamScript = NonNullable<OrgState["script"]>;

export const messageSchema = z.object({ role: z.enum(["user", "agent"]), text: z.string() });
export type OrgMessage = z.infer<typeof messageSchema>;
export const sharedThreadSchema = z.object({
  owner: z.string(), ownerName: z.string(), thread: z.string(), title: z.string(), repo: z.string(),
  harness: z.string().nullable(), model: z.string().nullable(), at: z.string(),
});
export type SharedThread = z.infer<typeof sharedThreadSchema>;
export const handoffSchema = z.object({
  repo: z.string(), branch: z.string(), title: z.string(), harness: z.string().nullable(), model: z.string().nullable(), reasoning: z.string().nullable().optional(),
  ownerName: z.string(), messages: z.array(messageSchema),
});

const role = z.enum(["admin", "member"]);
export const settingsSchema = z.object({
  email: z.string(),
  org: z.object({
    name: z.string(), role, repos: z.array(z.string()), instructions: z.string(), repo_rules: z.record(z.string(), z.string()),
    rules_editors: z.enum(["admins", "everyone"]), member_view: z.enum(["none", "shared", "all"]), admin_view: z.boolean(),
    sharing: z.string(), canEditRules: z.boolean(),
    // `payer`: this member pays for the team, so nobody removes them or makes them a member (#3917). Older websites send none.
    members: z.array(z.object({ email: z.string(), role, joined: z.boolean(), payer: z.boolean().default(false) })),
    // The invite link, for admins (ADR 20261118-120824). A website from before it sends neither.
    inviteLink: z.string().nullable().default(null), seats: z.number().nullable().default(null),
    // The shared Cloud environment (docs/scopes/org-cloud-environment.md): names only, never a key's value.
    environment: z.object({ keys: z.array(z.string()), mcp: z.array(z.object({ name: z.string(), url: z.string() })), repos: z.array(z.string()), setup: z.string() }).default({ keys: [], mcp: [], repos: [], setup: "" }),
  }).nullable(),
});
export type OrgSettings = z.infer<typeof settingsSchema>;
export type OrgChange = { action: string } & Record<string, unknown>;

const view = z.object({ state: stateSchema.nullable(), error: z.string().nullable() });
const ref = z.object({ owner: z.string(), thread: z.string() }).strict();

export const orgRpcContract = defineRpcContract({
  state: { input: z.object({}).strict(), output: view },
  list: { input: z.object({}).strict(), output: z.object({ threads: z.array(sharedThreadSchema) }) },
  view: { input: ref, output: z.object({ title: z.string(), messages: z.array(messageSchema) }) },
  takeover: { input: ref, output: z.object({ threadId: z.string() }) },
  thread: { input: z.object({ threadId: z.string() }).strict(), output: z.object({ eligible: z.boolean(), decided: z.boolean(), shared: z.boolean(), adminsSee: z.boolean() }) },
  share: { input: z.object({ threadId: z.string(), shared: z.boolean() }).strict(), output: z.object({ shared: z.boolean() }) },
  invite: { input: z.object({ orgId: z.string(), accept: z.boolean() }).strict(), output: view },
  settings: { input: z.object({ change: z.looseObject({ action: z.string() }).optional() }).strict(), output: settingsSchema },
  githubRepos: { input: z.object({}).strict(), output: z.object({ login: z.string().nullable(), repos: z.array(z.string()), pushed: z.record(z.string(), z.number()).default({}) }) },
  // Connects GitHub right in the Repos box: the same device flow as Settings → Cloud environment.
  github: {
    input: z.object({ action: z.enum(["status", "login", "cancel"]), requestId: z.string().max(100).default("") }).strict(),
    output: z.object({ state: z.string(), code: z.string().nullable(), url: z.string().nullable(), message: z.string().nullable() }),
  },
});
