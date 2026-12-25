import type { PromptDraftScope } from "@/hooks/usePromptDraftStorage";

const LEGACY_KEY = "pending";
const META_SEQ = -1;
const VOICE_RELOAD_GRACE_MS = 2_000;
/** How much audio each saved chunk holds. */
export const VOICE_CHUNK_MS = 2_000;
const activeIds = new Set<number>();
const activeListeners = new Set<(active: boolean) => void>();
let reloadBlockedUntil = 0;
let dbPromise: Promise<IDBDatabase> | null = null;

function notifyActiveChange(wasActive: boolean): void {
  const isActive = activeIds.size > 0;
  if (wasActive === isActive) return;
  for (const listener of activeListeners) listener(isActive);
}

export function subscribeVoiceRecordingActive(
  listener: (active: boolean) => void,
): () => void {
  activeListeners.add(listener);
  return () => {
    activeListeners.delete(listener);
  };
}

export interface VoiceRecordingMeta {
  draftScope?: PromptDraftScope;
  label?: string;
}

export interface SavedVoiceRecording {
  id: number;
  file: File;
  /** About how long it is. */
  seconds?: number;
  /** Set while the audio is kept after backup text: the text it last put in (#2896). */
  keptText?: string;
  /** Chunk 0, which holds the audio header, was never saved, so the file likely can't be played or transcribed. */
  missingStart?: boolean;
  /** Where the recording started, so recovery after a reload lands back in the right draft. */
  meta?: VoiceRecordingMeta;
}

function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("cloudroom-voice", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("recordings");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      open.result.onclose = () => {
        dbPromise = null;
      };
      resolve(open.result);
    };
  }).catch((error) => {
    dbPromise = null;
    throw error;
  });
  return dbPromise;
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const request = run(db.transaction("recordings", mode).objectStore("recordings"));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

const recordingRange = (id: number) => IDBKeyRange.bound([id, META_SEQ], [id, Infinity]);

export function startVoiceRecording(): number {
  const wasActive = activeIds.size > 0;
  const id = Date.now();
  activeIds.add(id);
  notifyActiveChange(wasActive);
  return id;
}

export const markVoiceRecordingActive = (id: number) => {
  const wasActive = activeIds.size > 0;
  activeIds.add(id);
  notifyActiveChange(wasActive);
};

export const releaseVoiceRecording = (id: number) => {
  const wasActive = activeIds.size > 0;
  if (activeIds.delete(id)) {
    reloadBlockedUntil = Date.now() + VOICE_RELOAD_GRACE_MS;
    notifyActiveChange(wasActive);
  }
};

export const hasActiveVoiceRecording = () => activeIds.size > 0;

/** True while recording, transcribing, or handing a finished transcript to the composer. */
export const isVoiceInputBusy = (): boolean =>
  activeIds.size > 0 || Date.now() < reloadBlockedUntil;

export const saveVoiceChunk = (id: number, seq: number, chunk: Blob) =>
  withStore("readwrite", (store) => store.put(chunk, [id, seq])).catch(() => {});

export const saveVoiceRecordingMeta = (id: number, meta: VoiceRecordingMeta) =>
  id > 0
    ? withStore("readwrite", (store) => store.put(meta, [id, META_SEQ])).catch(() => {})
    : Promise.resolve();

/** Marks a kept recording. Its key sorts after every chunk, so deleting the recording deletes the marker too. */
export const markVoiceRecordingKept = (id: number, text: string) =>
  id > 0
    ? withStore("readwrite", (store) => store.put(text, [id, Infinity])).catch(
        () => {},
      )
    : Promise.resolve();

export const deleteVoiceRecording = (id: number) =>
  withStore("readwrite", (store) =>
    store.delete(id === 0 ? LEGACY_KEY : recordingRange(id)),
  ).catch(() => {});

/** Removes every backed-up recording, for "Clear local data" and server identity changes. */
export async function clearVoiceRecordings(): Promise<void> {
  activeIds.clear();
  const pendingDb = dbPromise;
  dbPromise = null;
  if (pendingDb !== null) {
    try {
      (await pendingDb).close();
    } catch {}
  }
  if (typeof indexedDB === "undefined") return;
  await new Promise<void>((resolve) => {
    try {
      const request = indexedDB.deleteDatabase("cloudroom-voice");
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function readRecordingValues(
  id: number,
  missingStart?: boolean,
): Promise<SavedVoiceRecording | null> {
  const values = await withStore("readonly", (store) =>
    store.getAll(id === 0 ? LEGACY_KEY : recordingRange(id)),
  );
  const chunks = values.filter((value) => value instanceof Blob);
  if (chunks.length === 0) return null;
  const keptText = values.find((value) => typeof value === "string");
  const meta = values.find(
    (value) => value && typeof value === "object" && !(value instanceof Blob),
  ) as VoiceRecordingMeta | undefined;
  return {
    id,
    file: createRecordingFile(chunks, chunks[0]?.type || "audio/webm"),
    // The last chunk is half full on average.
    ...(id === 0
      ? {}
      : { seconds: Math.round(((chunks.length - 0.5) * VOICE_CHUNK_MS) / 1_000) }),
    ...(missingStart !== undefined ? { missingStart } : {}),
    ...(keptText !== undefined ? { keptText } : {}),
    ...(meta !== undefined ? { meta } : {}),
  };
}

/** Lists recordings from their keys alone, then reads audio only for the ones `wanted` accepts (#3708). */
export async function loadVoiceRecordings(
  wanted: (id: number) => boolean = () => true,
): Promise<SavedVoiceRecording[]> {
  const missingStartById = new Map<number, boolean>();
  const saved: SavedVoiceRecording[] = [];
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const request = db
        .transaction("recordings")
        .objectStore("recordings")
        .openKeyCursor();
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return resolve();
        const { key } = cursor;
        // Metadata (-1) and kept markers (Infinity) are read with their recording's audio below.
        if (Array.isArray(key) && (key[1] === META_SEQ || key[1] === Infinity)) {
          return cursor.continue();
        }
        const id =
          key === LEGACY_KEY ? 0 : Array.isArray(key) ? Number(key[0]) : null;
        // The cursor walks keys in order, so a recording's first chunk key here is its lowest saved chunk.
        if (id !== null && !activeIds.has(id) && wanted(id)) {
          missingStartById.set(id, Array.isArray(key) && key[1] !== 0);
        }
        // One step per recording: skip the rest of its chunks. A finite seq keeps the jump ahead of the cursor, so it can't throw.
        if (Array.isArray(key) && typeof key[1] === "number") {
          cursor.continue([key[0], Infinity]);
        } else {
          cursor.continue();
        }
      };
    });
    for (const [id, missingStart] of missingStartById) {
      const recording = await readRecordingValues(id, missingStart);
      if (recording) saved.push(recording);
    }
  } catch {
    return [];
  }
  return saved;
}

export function createRecordingFile(chunks: Blob[], mimeType: string): File {
  const baseType = mimeType.split(";", 1)[0]?.trim().toLowerCase() || "audio/webm";
  const extension = baseType.includes("ogg")
    ? "ogg"
    : baseType.includes("mp4")
      ? "mp4"
      : "webm";
  return new File(chunks, `recording.${extension}`, { type: baseType });
}

export function downloadVoiceRecording(file: File, recordingId?: number): void {
  const extension = file.name.split(".").pop() || "webm";
  const filename =
    recordingId && recordingId > 0
      ? `voice-${new Date(recordingId).toISOString().replace(/[:.]/g, "-")}.${extension}`
      : file.name;
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Delay revoking so mobile browsers finish opening the blob download.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
