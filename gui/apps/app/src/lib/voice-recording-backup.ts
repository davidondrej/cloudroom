const LEGACY_KEY = "pending";
const activeIds = new Set<number>();
let dbPromise: Promise<IDBDatabase> | null = null;

export interface SavedVoiceRecording {
  id: number;
  file: File;
  /** Set while the audio is kept after backup text: the text it last put in (#2896). */
  keptText?: string;
  /** Chunk 0, which holds the audio header, was never saved, so the file likely can't be played or transcribed. */
  missingStart?: boolean;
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

const recordingRange = (id: number) => IDBKeyRange.bound([id, 0], [id, Infinity]);

export function startVoiceRecording(): number {
  const id = Date.now();
  activeIds.add(id);
  return id;
}

export const markVoiceRecordingActive = (id: number) => {
  activeIds.add(id);
};

export const releaseVoiceRecording = (id: number) => activeIds.delete(id);

export const hasActiveVoiceRecording = () => activeIds.size > 0;

export const saveVoiceChunk = (id: number, seq: number, chunk: Blob) =>
  withStore("readwrite", (store) => store.put(chunk, [id, seq])).catch(() => {});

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

export async function loadVoiceRecordings(): Promise<SavedVoiceRecording[]> {
  const savedById = new Map<number, { chunks: Blob[]; missingStart: boolean }>();
  const keptById = new Map<number, string>();
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const request = db.transaction("recordings").objectStore("recordings").openCursor();
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return resolve();
        const { key, value } = cursor;
        const id = key === LEGACY_KEY ? 0 : Array.isArray(key) ? Number(key[0]) : null;
        if (id !== null && !activeIds.has(id) && value instanceof Blob) {
          // The cursor walks keys in order, so a recording's first chunk here is its lowest saved one.
          const saved = savedById.get(id) ?? { chunks: [], missingStart: Array.isArray(key) && key[1] !== 0 };
          saved.chunks.push(value);
          savedById.set(id, saved);
        } else if (id !== null && typeof value === "string") {
          keptById.set(id, value);
        }
        cursor.continue();
      };
    });
  } catch {
    return [];
  }
  return [...savedById].map(([id, { chunks, missingStart }]) => {
    const keptText = keptById.get(id);
    return {
      id,
      file: createRecordingFile(chunks, chunks[0]?.type || "audio/webm"),
      missingStart,
      ...(keptText !== undefined ? { keptText } : {}),
    };
  });
}

export function createRecordingFile(chunks: Blob[], mimeType: string): File {
  const extension = mimeType.includes("ogg")
    ? "ogg"
    : mimeType.includes("mp4")
      ? "mp4"
      : "webm";
  return new File(chunks, `recording.${extension}`, { type: mimeType });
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
