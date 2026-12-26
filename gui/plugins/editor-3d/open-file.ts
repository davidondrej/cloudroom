// One open model file: its 3D view, the version that view came from, and its loads and saves.
import type { PluginFileOpenerSource } from "@cloudroom/plugin-sdk/app";
import { Viewport } from "./viewport.js";

const enc = encodeURIComponent;

/** Where the app serves the file. It also tells files apart. */
export function fileUrl(
  path: string,
  source: PluginFileOpenerSource,
): string | null {
  const { kind, threadId, projectId, experimental_hostId: hostId } = source;
  const parts = path.split("/").map(enc).join("/");
  if (threadId) {
    const thread = `/api/v1/threads/${enc(threadId)}`;
    if (kind === "host")
      return `${thread}/host-files/content?path=${enc(path)}`;
    if (kind === "thread-storage")
      return `${thread}/thread-storage/files/${parts}`;
    return `${thread}/worktree/files/${parts}`;
  }
  if (kind !== "workspace" || !projectId) return null;
  return `/api/v1/projects/${enc(projectId)}/files/content?path=${enc(path)}${hostId ? `&hostId=${enc(hostId)}` : ""}`;
}

async function sha256(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

const toBase64 = (bytes: ArrayBuffer) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve((reader.result as string).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(new Blob([bytes]));
  });

/** Files whose tab is gone, but not their unsaved edits. Opening the file again picks them up. */
const parked = new Map<string, OpenFile>();

export const openFile = (url: string, extension: string): OpenFile =>
  parked.get(url) ?? new OpenFile(url, extension);

class OpenFile {
  readonly view = new Viewport();
  /** The file can be saved in place. Kept here, so the buttons don't jump when its tab comes back. */
  canWrite = false;
  /** The hash of the version on screen. */
  private version: string | null = null;
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly url: string,
    private readonly extension: string,
  ) {}

  attach(container: HTMLElement): void {
    parked.delete(this.url);
    this.view.attach(container);
  }

  /** The tab closed, or its page went into the background and may come back. */
  detach(): void {
    parked.set(this.url, this);
    // In turn, so a save or a recording that still runs can finish.
    void this.inTurn(async () => {
      if (parked.get(this.url) !== this) return;
      this.view.detach();
      if (!this.view.getState().dirty) parked.delete(this.url);
    });
  }

  /** Loads, saves and exports take turns, so none sees another one half done. */
  inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = this.last.then(work);
    this.last = result.catch(() => {});
    return result;
  }

  /** Shows the file's current version. False when that would drop unsaved edits, unless `force` allows it. */
  refresh(force = false): Promise<boolean> {
    return this.inTurn(async () => {
      const response = await fetch(this.url, {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!response.ok)
        throw new Error(`The file could not be read (${response.status}).`);
      const bytes = await response.arrayBuffer();
      const version = await sha256(bytes);
      if (version === this.version) return true;
      if (!(await this.view.load(bytes, this.extension, force))) return false;
      this.version = version;
      return true;
    });
  }

  /** Saves the edits with `write`, which gets the version they are based on. False when the file is newer than that. */
  save(
    write: (base64: string, version: string | null) => Promise<boolean>,
  ): Promise<boolean> {
    return this.inTurn(async () => {
      const glb = await this.view.exportGlb(true);
      if (!(await write(await toBase64(glb), this.version))) return false;
      this.version = await sha256(glb);
      this.view.markSaved();
      return true;
    });
  }
}
