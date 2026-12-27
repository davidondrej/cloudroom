import { z } from "zod";
import {
  refineTurnRequestRetryMarker,
  systemMessageKindSchema,
  systemMessageSubjectSchema,
  turnRequestEventDataSchema,
  turnRequestTargetSchema,
} from "./event-data.js";
import {
  getThreadEventScopeTurnId,
  type ThreadEvent,
  type ThreadEventType,
  threadEventSchema,
  threadEventScopeSchema,
  threadEventTypeSchema,
} from "./events.js";
import { convertLegacyStoredThreadEvent } from "./old-events.js";
import { num, text } from "./shapes.js";

const storedRowSchema = z.object({
  id: text,
  scope: threadEventScopeSchema,
  threadId: text,
  seq: num,
  type: threadEventTypeSchema,
  data: z.record(z.string(), z.unknown()),
  createdAt: num,
});
type StoredRow = z.infer<typeof storedRowSchema>;
type RowBase = Omit<StoredRow, "type" | "data">;

type DataOf<Event> = Event extends ThreadEvent
  ? Omit<Event, "threadId" | "type" | "scope">
  : never;
type RowOf<Event extends ThreadEvent> = RowBase & {
  type: Event["type"];
  data: DataOf<Event>;
};
type EventOf<Type extends ThreadEventType> = Extract<
  ThreadEvent,
  { type: Type }
>;

export type StoredThreadEventDataForType<Type extends ThreadEventType> = DataOf<
  EventOf<Type>
>;
export type ThreadEventRowOfType<Type extends ThreadEventType> = RowOf<
  EventOf<Type>
>;
export type ThreadEventRow = {
  [Type in ThreadEventType]: ThreadEventRowOfType<Type>;
}[ThreadEventType];

const storedTurnRequestSchema = turnRequestEventDataSchema
  .extend({
    senderThreadId: text.nullable().default(null),
    target: turnRequestTargetSchema.default({ kind: "new-turn" }),
    systemMessageKind: systemMessageKindSchema.default("unlabeled"),
    systemMessageSubject: systemMessageSubjectSchema.nullable().default(null),
  })
  .superRefine(refineTurnRequestRetryMarker);

export function parseStoredThreadEvent(
  args: Pick<StoredRow, "data" | "scope" | "threadId" | "type"> & {
    providerThreadId?: string | null;
  },
): ThreadEvent {
  const { providerThreadId, threadId } = args;
  const scope = threadEventScopeSchema.safeParse(args.scope).data;
  if (!scope) throw new Error("Stored thread event is missing valid scope");

  const { type, data } = convertLegacyStoredThreadEvent(args, {
    turnId: getThreadEventScopeTurnId(scope) ?? null,
  });
  const current: StoredRow["data"] =
    type === "client/turn/requested"
      ? storedTurnRequestSchema.parse(data)
      : data;
  const { scope: _scope, turnId: _turnId, ...fields } = current;
  return threadEventSchema.parse({
    ...fields,
    ...(providerThreadId != null && { providerThreadId }),
    scope,
    threadId,
    type,
  });
}

export function buildThreadEventRow({
  event,
  ...row
}: RowBase & { event: ThreadEvent }): ThreadEventRow {
  const { scope: _scope, threadId: _threadId, type, ...data } = event;
  return { ...row, type, data } as ThreadEventRow;
}

/** The reverse of {@link buildThreadEventRow}. */
export const buildThreadEvent = (row: ThreadEventRow): ThreadEvent => {
  const { type, data, scope, threadId } = row;
  return parseStoredThreadEvent({ type, data, scope, threadId });
};

function currentRow(row: StoredRow): ThreadEventRow {
  const { id, scope, threadId, seq, createdAt } = row;
  const event = parseStoredThreadEvent(row);
  return buildThreadEventRow({ id, scope, threadId, seq, createdAt, event });
}
export const threadEventRowSchema = storedRowSchema.transform(currentRow);
/** Runs on every stored row, so it skips the cost of the transform. */
export const parseThreadEventRow = (value: unknown): ThreadEventRow =>
  currentRow(storedRowSchema.parse(value));
