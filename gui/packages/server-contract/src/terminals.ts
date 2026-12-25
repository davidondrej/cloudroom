import {
  terminalColsSchema,
  terminalDataBase64Schema,
  terminalRowsSchema,
  terminalSessionCloseReasonSchema,
  terminalSessionStatusSchema,
} from "@cloudroom/domain";
import { count, flag, nonEmpty, text } from "@cloudroom/domain/shapes";
import { z } from "zod";
import { get, patch, post } from "@cloudroom/host-daemon-contract/routes";

const size = { cols: terminalColsSchema, rows: terminalRowsSchema };
const data = { dataBase64: terminalDataBase64Schema };
const trimmed = text.trim().min(1);
const title = trimmed.max(200);
/** Query values arrive as text. */
const queryCount = z.coerce.number().int().nonnegative();
const queryPositive = z.coerce.number().int().positive();
const exitCode = z.number().int().nullable();

export const terminalSessionSchema = z.object({
  id: nonEmpty,
  threadId: nonEmpty.nullable(),
  environmentId: nonEmpty.nullable(),
  hostId: nonEmpty,
  title: nonEmpty,
  initialCwd: nonEmpty,
  ...size,
  status: terminalSessionStatusSchema,
  exitCode,
  closeReason: terminalSessionCloseReasonSchema.nullable(),
  createdAt: count,
  updatedAt: count,
  lastUserInputAt: count.nullable(),
});
export type TerminalSession = z.infer<typeof terminalSessionSchema>;

export const terminalListResponseSchema = z.object({
  sessions: z.array(terminalSessionSchema),
});
export type TerminalListResponse = z.infer<typeof terminalListResponseSchema>;

const terminalListQuerySchema = z
  .strictObject({
    cwd: trimmed.optional(),
    environmentId: nonEmpty.optional(),
    hostId: nonEmpty.optional(),
    threadId: nonEmpty.optional(),
  })
  .refine(
    ({ threadId, environmentId, hostId }) =>
      [threadId, environmentId, hostId].filter((id) => id !== undefined)
        .length === 1,
    "Exactly one terminal scope must be provided: threadId, environmentId, or hostId",
  )
  .refine(
    ({ cwd, hostId }) => cwd === undefined || hostId !== undefined,
    "cwd can only be provided with hostId",
  );
export type TerminalListQuery = z.infer<typeof terminalListQuerySchema>;

export const terminalCreateTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("thread"), threadId: nonEmpty }),
  z.strictObject({ kind: z.literal("environment"), environmentId: nonEmpty }),
  z.strictObject({
    kind: z.literal("host_path"),
    hostId: nonEmpty,
    cwd: trimmed.nullable(),
  }),
]);
export type TerminalCreateTarget = z.infer<typeof terminalCreateTargetSchema>;

export const createTerminalRequestSchema = z.strictObject({
  ...size,
  start: z
    .discriminatedUnion("mode", [
      z.strictObject({ mode: z.literal("shell") }),
      z.strictObject({
        mode: z.literal("command"),
        command: trimmed.max(10_000),
      }),
      z.strictObject({
        mode: z.literal("argv"),
        argv: z.array(text.max(10_000)).min(1).max(256),
      }),
    ])
    .optional(),
  target: terminalCreateTargetSchema,
  title: title.optional(),
});
export type CreateTerminalRequest = z.infer<typeof createTerminalRequestSchema>;

const closeTerminalRequestSchema = z.strictObject({
  mode: z.enum(["force", "if-clean"]),
  reason: z.literal("user"),
});
export type CloseTerminalRequest = z.infer<typeof closeTerminalRequestSchema>;

const updateTerminalRequestSchema = z.strictObject({ title });
export type UpdateTerminalRequest = z.infer<typeof updateTerminalRequestSchema>;

export const terminalOutputChunkSchema = z.strictObject({
  seq: count,
  ...data,
});
export type TerminalOutputChunk = z.infer<typeof terminalOutputChunkSchema>;

const terminalInputRequestSchema = z.strictObject(data);
export type TerminalInputRequest = z.infer<typeof terminalInputRequestSchema>;

const terminalResizeRequestSchema = z.strictObject(size);
export type TerminalResizeRequest = z.infer<typeof terminalResizeRequestSchema>;

const terminalOutputQuerySchema = z.strictObject({
  sinceSeq: queryCount.optional(),
  tailBytes: queryPositive.max(4 * 1024 * 1024).optional(),
  limitChunks: queryPositive.max(10_000).optional(),
});
export type TerminalOutputQuery = z.infer<typeof terminalOutputQuerySchema>;

export const terminalWebSocketQuerySchema = z.strictObject({
  sinceSeq: queryCount.default(0),
});

export const terminalOutputResponseSchema = z.strictObject({
  chunks: z.array(terminalOutputChunkSchema),
  nextSeq: count,
  truncated: flag,
  exitCode: exitCode.optional(),
});
export type TerminalOutputResponse = z.infer<
  typeof terminalOutputResponseSchema
>;

export const terminalClientMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("input"), ...data }),
  z.strictObject({ type: z.literal("resize"), ...size }),
  z.strictObject({ type: z.literal("close"), reason: z.literal("user") }),
  z.strictObject({ type: z.literal("ping") }),
]);
export type TerminalClientMessage = z.infer<typeof terminalClientMessageSchema>;

const session = terminalSessionSchema;

export const terminalServerMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("attached"),
    session,
    replayStartSeq: count,
    nextSeq: count,
  }),
  z.strictObject({
    type: z.literal("output"),
    chunk: terminalOutputChunkSchema,
  }),
  z.strictObject({ type: z.literal("session-updated"), session }),
  z.strictObject({ type: z.literal("exited"), session }),
  z.strictObject({
    type: z.literal("error"),
    code: nonEmpty,
    message: nonEmpty,
  }),
  z.strictObject({ type: z.literal("pong") }),
]);
export type TerminalServerMessage = z.infer<typeof terminalServerMessageSchema>;

export const terminalRoutes = {
  list: get("/terminals", {
    query: terminalListQuerySchema,
  }).reply<TerminalListResponse>(),
  create: post("/terminals", { json: createTerminalRequestSchema }).reply<
    TerminalSession,
    201
  >(),
  get: get("/terminals/:terminalId").reply<TerminalSession>(),
  update: patch("/terminals/:terminalId", {
    json: updateTerminalRequestSchema,
  }).reply<TerminalSession>(),
  restart: post("/terminals/:terminalId/restart", {
    json: z.strictObject({}),
  }).reply<TerminalSession, 201>(),
  close: post("/terminals/:terminalId/close", {
    json: closeTerminalRequestSchema,
  }).reply<TerminalSession>(),
  input: post("/terminals/:terminalId/input", {
    json: terminalInputRequestSchema,
  }).reply<TerminalSession>(),
  resize: post("/terminals/:terminalId/resize", {
    json: terminalResizeRequestSchema,
  }).reply<TerminalSession>(),
  output: get("/terminals/:terminalId/output", {
    query: terminalOutputQuerySchema.optional(),
  }).reply<TerminalOutputResponse>(),
};
