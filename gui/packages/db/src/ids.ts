import { randomBytes } from "node:crypto";
import { GENERATED_ID_ALPHABET, GENERATED_ID_SUFFIX_LENGTH } from "@cloudroom/domain";

function randomSuffix(): string {
  let suffix = "";
  for (const byte of randomBytes(GENERATED_ID_SUFFIX_LENGTH)) {
    suffix += GENERATED_ID_ALPHABET[byte % GENERATED_ID_ALPHABET.length];
  }
  return suffix;
}

function createId(prefix: string): string {
  return `${prefix}_${randomSuffix()}`;
}

export function createHostId(): string {
  return createId("host");
}

export function createProjectId(): string {
  return createId("proj");
}

export function createProjectSourceId(): string {
  return createId("src");
}

export function createEnvironmentId(): string {
  return createId("env");
}

export function createThreadId(): string {
  return createId("thr");
}

export function createThreadSectionId(): string {
  return createId("sec");
}

export function createThreadProvisioningId(): string {
  return createId("tpv");
}

const EVENT_ID_TIME_LENGTH = 9;

/**
 * Starts with the time, so new events land next to each other in the primary key index. A fully random ID put
 * every insert on a random page of that index, and each one is a 4 KB disk write (#1248). The alphabet is in
 * byte order, so IDs sort by time. The event's order is its `sequence`; token telemetry finds the events
 * written since its last send by the time.
 */
export function createEventId(): string {
  return `${eventIdTime(Date.now())}${randomSuffix()}`;
}

/** The start of the IDs of events written at `at` (ms since 1970): IDs of later events sort after it. */
export function eventIdTime(at: number): string {
  let time = "";
  let rest = at;
  for (let position = 0; position < EVENT_ID_TIME_LENGTH; position += 1) {
    time = GENERATED_ID_ALPHABET[rest % GENERATED_ID_ALPHABET.length] + time;
    rest = Math.floor(rest / GENERATED_ID_ALPHABET.length);
  }
  return `evt_${time}`;
}

export function createPromptHistoryEntryId(): string {
  return createId("phist");
}

// Keep the author across Teleport and Send now, even when the queue clears the reason it was held.
const GUEST_QUEUE_PREFIX = "qmsg_guest";
export function isGuestQueuedMessage(id: string): boolean {
  return id.startsWith(`${GUEST_QUEUE_PREFIX}_`);
}

export function createQueuedThreadMessageId(guest = false): string {
  return createId(guest ? GUEST_QUEUE_PREFIX : "qmsg");
}

export function createQueuedThreadMessageClaimToken(): string {
  return createId("qclaim");
}

export function createPendingInteractionId(): string {
  return createId("pint");
}

export function createHostDaemonSessionId(): string {
  return createId("hses");
}

export function createTerminalSessionId(): string {
  return createId("term");
}
