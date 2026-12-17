import { defineRpcContract } from "@cloudroom/plugin-sdk";
import { z } from "zod";

export const repoSlugSchema = z.string().regex(/^[\w.-]+\/[\w.-]+$/);
export const positiveIntSchema = z.number().int().positive();
export const nonEmptyTextSchema = z.string().refine((s) => s.trim().length > 0, "must not be blank");

const itemRefSchema = z.object({ repo: repoSlugSchema, number: positiveIntSchema }).strict();
const okSchema = z.object({ ok: z.literal(true) }).strict();

export const repoBindingSchema = z
  .object({ repo: repoSlugSchema, projectId: z.string().nullable() })
  .strict();

export const cachedItemSchema = z
  .object({
    repo: repoSlugSchema,
    number: positiveIntSchema,
    kind: z.enum(["issue", "pr"]),
    title: z.string(),
    state: z.string(),
    author: z.string(),
    authorAssociation: z.string(),
    labels: z.array(z.string()),
    assignees: z.array(z.string()),
    url: z.string(),
    body: z.string(),
    updatedAt: z.string(),
  })
  .strict();

export const ghCommentSchema = z
  .object({ author: z.string(), body: z.string(), createdAt: z.string() })
  .strict();

export const threadLinkSchema = z
  .object({
    kind: z.enum(["issue", "pr"]),
    repo: repoSlugSchema,
    number: positiveIntSchema,
    threadId: z.string().min(1),
    createdAt: z.string(),
  })
  .strict();

const sourceThreadSchema = z.object({
  threadId: z.string().min(1),
  title: z.string(),
  archived: z.boolean(),
}).strict();

export type SourceThread = z.infer<typeof sourceThreadSchema>;

export const pullDetailSchema = z
  .object({
    repo: repoSlugSchema,
    number: positiveIntSchema,
    title: z.string(),
    state: z.string(),
    author: z.string(),
    authorAssociation: z.string(),
    body: z.string(),
    url: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
    baseRefName: z.string(),
    headRefName: z.string(),
    additions: z.number().nonnegative(),
    deletions: z.number().nonnegative(),
    changedFiles: z.number().int().nonnegative(),
    labels: z.array(z.string()),
    assignees: z.array(z.string()),
    reviewDecision: z.string(),
    mergeStateStatus: z.string(),
    reviewRequests: z.array(z.string()),
    checks: z.array(
      z
        .object({
          name: z.string(),
          status: z.enum(["success", "failure", "pending", "neutral"]),
          url: z.string(),
        })
        .strict(),
    ),
    comments: z.array(ghCommentSchema),
    reviews: z.array(
      z.object({ author: z.string(), state: z.string(), body: z.string(), createdAt: z.string() }).strict(),
    ),
    reviewThreads: z.array(
      z
        .object({
          path: z.string(),
          line: z.number().int().nonnegative().nullable(),
          diffHunk: z.string(),
          comments: z.array(ghCommentSchema),
        })
        .strict(),
    ),
    files: z.array(
      z
        .object({
          path: z.string(),
          status: z.string(),
          additions: z.number().nonnegative(),
          deletions: z.number().nonnegative(),
          patch: z.string().nullable(),
        })
        .strict(),
    ),
  })
  .strict();

export const issueDetailSchema = z
  .object({
    repo: repoSlugSchema,
    number: positiveIntSchema,
    title: z.string(),
    state: z.string(),
    author: z.string(),
    authorAssociation: z.string(),
    body: z.string(),
    labels: z.array(z.string()),
    assignees: z.array(z.string()),
    url: z.string(),
    updatedAt: z.string(),
    comments: z.array(ghCommentSchema),
  })
  .strict();

export const githubRpcContract = defineRpcContract({
  status: {
    input: z.null(),
    output: z
      .object({
        ghOk: z.boolean(),
        ghState: z.enum(["ready", "needs_configuration", "unavailable"]),
        ghError: z.string().nullable(),
        repos: z.array(repoBindingSchema),
        lastSyncedAt: z.string().nullable(),
      })
      .strict(),
  },
  refresh: {
    input: z.null(),
    output: z.object({ repos: z.number().int().nonnegative(), items: z.number().int().nonnegative() }).strict(),
  },
  listItems: {
    input: z
      .object({
        kind: z.enum(["issue", "pr"]).optional(),
        repo: repoSlugSchema.optional(),
        query: z.string().optional(),
        state: z.enum(["open", "closed"]).optional(),
        mine: z.boolean().optional(),
      })
      .strict(),
    output: z.object({ items: z.array(cachedItemSchema) }).strict(),
  },
  viewer: {
    input: z.null(),
    output: z.object({ login: z.string().min(1) }).strict(),
  },
  assignableUsers: {
    input: z.object({ repo: repoSlugSchema }).strict(),
    output: z.object({ users: z.array(z.string().min(1)) }).strict(),
  },
  repositoryLabels: {
    input: z.object({ repo: repoSlugSchema }).strict(),
    output: z.object({ labels: z.array(z.string().min(1)) }).strict(),
  },
  setIssueState: {
    input: itemRefSchema.extend({ state: z.enum(["open", "closed"]) }).strict(),
    output: okSchema,
  },
  setAssignees: {
    input: itemRefSchema.extend({ assignees: z.array(z.string().min(1)) }).strict(),
    output: z.object({ ok: z.literal(true), assignees: z.array(z.string().min(1)) }).strict(),
  },
  setLabels: {
    input: itemRefSchema.extend({ labels: z.array(z.string()) }).strict(),
    output: z.object({ ok: z.literal(true), labels: z.array(z.string().min(1)) }).strict(),
  },
  getIssue: {
    input: itemRefSchema,
    output: z.object({ issue: issueDetailSchema }).strict(),
  },
  getPull: {
    input: itemRefSchema,
    output: z.object({ pull: pullDetailSchema }).strict(),
  },
  commentPull: {
    input: itemRefSchema.extend({ body: nonEmptyTextSchema }).strict(),
    output: okSchema,
  },
  pullThreads: {
    input: z.object({ repos: z.array(repoBindingSchema) }).strict(),
    output: z.object({ threads: z.record(z.string(), sourceThreadSchema) }).strict(),
  },
  unarchiveThread: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: okSchema,
  },
  pullForThread: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z
      .object({
        pull: z
          .object({
            repo: repoSlugSchema,
            number: positiveIntSchema,
            environmentId: z.string().nullable(),
          })
          .strict()
          .nullable(),
      })
      .strict(),
  },
  commentIssue: {
    input: itemRefSchema.extend({ body: nonEmptyTextSchema }).strict(),
    output: okSchema,
  },
  createIssue: {
    input: z.object({ repo: repoSlugSchema, title: nonEmptyTextSchema, body: z.string().optional() }).strict(),
    output: z.object({ number: positiveIntSchema.nullable(), url: z.string() }).strict(),
  },
  startWork: {
    input: itemRefSchema,
    output: z.object({ threadId: z.string().min(1) }).strict(),
  },
  startReview: {
    input: itemRefSchema,
    output: z.object({ threadId: z.string().min(1) }).strict(),
  },
  listLinks: {
    input: z.null(),
    output: z.object({ links: z.record(z.string(), z.array(threadLinkSchema)) }).strict(),
  },
});

export type CachedItem = z.infer<typeof cachedItemSchema>;
export type IssueDetail = z.infer<typeof issueDetailSchema>;
export type PullDetail = z.infer<typeof pullDetailSchema>;
export type ThreadLink = z.infer<typeof threadLinkSchema>;
export type RepoBinding = z.infer<typeof repoBindingSchema>;
