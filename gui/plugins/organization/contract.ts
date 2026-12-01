import { defineRpcContract } from "@cloudroom/plugin-sdk";
import { z } from "zod";

// The website's answers (web/lib/org.ts) and the RPC between this plugin's page and its server.
export const STATE_CHANNEL = "state";

export const stateSchema = z.object({
  account: z.string().optional(),
  org: z.object({
    name: z.string(), role: z.enum(["admin", "member"]), repos: z.array(z.string()), instructions: z.string(), repo_rules: z.record(z.string(), z.string()).default({}),
    member_view: z.enum(["none", "shared", "all"]).default("shared"), admins_see_locked: z.boolean().default(true),
    // The team board (ADR 20261118-201443): this app sends cards and shows the Board tab.
    board: z.boolean().default(false),
  }).nullable(),
  invites: z.array(z.object({ orgId: z.string(), name: z.string() })),
  mine: z.array(z.object({ thread: z.string(), shared: z.boolean(), locked: z.boolean().default(false) })),
  taken: z.array(z.string()),
  recheck_ms: z.number().int().positive(),
});
export type OrgState = z.infer<typeof stateSchema>;

export const messageSchema = z.object({ role: z.enum(["user", "agent"]), text: z.string() });
export type OrgMessage = z.infer<typeof messageSchema>;
export const sharedThreadSchema = z.object({
  owner: z.string(), ownerName: z.string(), thread: z.string(), title: z.string(), repo: z.string(),
  harness: z.string().nullable(), model: z.string().nullable(), at: z.string(),
});
export type SharedThread = z.infer<typeof sharedThreadSchema>;
// The team board (web/lib/org-board.ts): teammates' threads as cards, Local and Cloud. Never messages.
export const boardCardSchema = z.object({
  owner: z.string(), ownerName: z.string(), thread: z.string(), repo: z.string(), local: z.boolean(), title: z.string(), purpose: z.string().nullable(),
  percent: z.number().nullable(), status: z.enum(["working", "waiting", "idle", "done"]), model: z.string().nullable(), at: z.string(),
  pr: z.object({ number: z.number(), url: z.string(), state: z.enum(["draft", "open", "merged", "closed"]), checks: z.enum(["passing", "failing", "pending", "none"]) }).nullable(),
});
export type BoardCard = z.infer<typeof boardCardSchema>;
export const boardSchema = z.object({ people: z.array(z.object({ owner: z.string(), name: z.string() })), cards: z.array(boardCardSchema) });
export type Board = z.infer<typeof boardSchema>;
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
    sharing: z.string(), canEditRules: z.boolean(), board: z.boolean().default(false),
    members: z.array(z.object({ email: z.string(), role, joined: z.boolean(), sees: z.array(z.string()).nullable().default(null) })),
    // The invite link, for admins (ADR 20261118-120824). A website from before it sends neither.
    inviteLink: z.string().nullable().default(null), seats: z.number().nullable().default(null),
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
  board: { input: z.object({}).strict(), output: boardSchema },
  search: { input: z.object({ query: z.string().max(200) }).strict(), output: z.object({ cards: z.array(boardCardSchema) }) },
  fork: { input: ref, output: z.object({ threadId: z.string() }) },
  thread: { input: z.object({ threadId: z.string() }).strict(), output: z.object({ eligible: z.boolean(), shared: z.boolean(), adminsSee: z.boolean() }) },
  share: { input: z.object({ threadId: z.string(), shared: z.boolean() }).strict(), output: z.object({ shared: z.boolean() }) },
  invite: { input: z.object({ orgId: z.string(), accept: z.boolean() }).strict(), output: view },
  settings: { input: z.object({ change: z.looseObject({ action: z.string() }).optional() }).strict(), output: settingsSchema },
  githubRepos: { input: z.object({}).strict(), output: z.object({ login: z.string().nullable(), repos: z.array(z.string()) }) },
});
