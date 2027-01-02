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
  // Multiplayer threads (web/lib/org-guests.ts): the teammates to tag with @, the chats they tagged this account in
  // (`open` until it answers the popup), and who may type in its own threads. Older websites send none.
  people: z.array(z.object({ id: z.string(), name: z.string() })).default([]),
  chats: z.array(z.object({ owner: z.string(), ownerName: z.string(), thread: z.string(), title: z.string(), repo: z.string(), at: z.string(), open: z.boolean() })).default([]),
  guests: z.record(z.string(), z.array(z.string())).default({}),
  recheck_ms: z.number().int().positive(),
});
export type OrgState = z.infer<typeof stateSchema>;
export type TeamScript = NonNullable<OrgState["script"]>;
export type GuestChat = OrgState["chats"][number];

/** `from`: the invited teammate who typed it. Their name and a colon lead the text too. Older websites send no `id`. */
export const messageSchema = z.object({ id: z.string().optional(), role: z.enum(["user", "agent"]), text: z.string(), from: z.string().optional() });
export type OrgMessage = z.infer<typeof messageSchema>;
/** A guest's view is live: asked again after `next_ms` with `seen`, it waits for something new and brings only the newest messages. */
export const chatViewSchema = z.object({
  title: z.string(), messages: z.array(messageSchema),
  working: z.boolean().default(false), seen: z.string().optional(), next_ms: z.number().int().positive().default(20_000),
});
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

/** The API keys teammates share (docs/scopes/organizations.md#api-keys), without their values. `to`: who has it, besides
 *  its owner. `copied`: who took a copy, for whoever manages it; `gone` means they no longer have access. */
export const teamKeysSchema = z.object({
  me: z.string(), people: z.array(z.string()),
  keys: z.array(z.object({
    id: z.string(), name: z.string(), hint: z.string(), at: z.string(), by: z.string().nullable(), manage: z.boolean(),
    to: z.array(z.string()), copied: z.array(z.object({ email: z.string(), at: z.string(), gone: z.boolean() })),
  })),
});
export type TeamKeys = z.infer<typeof teamKeysSchema>;
export type OrgChange = { action: string } & Record<string, unknown>;

const view = z.object({ state: stateSchema.nullable(), error: z.string().nullable() });
const ref = z.object({ owner: z.string(), thread: z.string() }).strict();

export const orgRpcContract = defineRpcContract({
  state: { input: z.object({}).strict(), output: view },
  list: { input: z.object({}).strict(), output: z.object({ threads: z.array(sharedThreadSchema) }) },
  view: { input: ref.extend({ seen: z.string().optional() }), output: chatViewSchema },
  say: { input: ref.extend({ id: z.string(), text: z.string() }), output: z.object({ ok: z.boolean() }) },
  answered: { input: ref, output: z.object({ ok: z.boolean() }) },
  takeover: { input: ref, output: z.object({ threadId: z.string() }) },
  thread: { input: z.object({ threadId: z.string() }).strict(), output: z.object({ eligible: z.boolean(), decided: z.boolean(), shared: z.boolean(), adminsSee: z.boolean(), guests: z.array(z.string()) }) },
  share: { input: z.object({ threadId: z.string(), shared: z.boolean() }).strict(), output: z.object({ shared: z.boolean() }) },
  invite: { input: z.object({ orgId: z.string(), accept: z.boolean() }).strict(), output: view },
  keys: { input: z.object({}).strict(), output: teamKeysSchema },
  refresh: { input: z.object({}).strict(), output: z.object({ ok: z.boolean() }) },
  settings: { input: z.object({ change: z.looseObject({ action: z.string() }).optional() }).strict(), output: settingsSchema },
  githubRepos: { input: z.object({}).strict(), output: z.object({ login: z.string().nullable(), repos: z.array(z.string()), pushed: z.record(z.string(), z.number()).default({}) }) },
  // Connects GitHub right in the Repos box: the same device flow as Settings → Cloud environment.
  github: {
    input: z.object({ action: z.enum(["status", "login", "cancel"]), requestId: z.string().max(100).default("") }).strict(),
    output: z.object({ state: z.string(), code: z.string().nullable(), url: z.string().nullable(), message: z.string().nullable() }),
  },
});
