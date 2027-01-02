import { defineRpcContract, type RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";

// "Sites & files" (docs/scopes/hosting-offering.md, docs/scopes/storage-offering.md): the page for what `room-cli deploy`
// and `room-cli storage` manage. The website holds everything; this passes each step on, signed in as this account.
export interface Site {
  slug: string;
  url: string;
  target?: "r2" | "metal";
  tier?: string;
  sleepMinutes?: number;
  runtime?: string;
  visibility: "private" | "public";
  status: "active" | "grace" | "paused" | "killed";
  updatedAt: string;
}
export interface StoredFile {
  key: string;
  size: number;
  modified_at: string;
}
/** One half of the page. `error`: the website's own words, like "Hosting is not set up yet". */
export type Half<T> = { items: T[]; cost: string | null; error: string | null };
export type View = { sites: Half<Site>; files: Half<StoredFile> };

const slug = z.string().min(1).max(80);
const key = z.string().min(1).max(1_000);

export const rpcContract = defineRpcContract({
  view: { input: z.null(), output: z.custom<View>() },
  setVisibility: { input: z.object({ slug, visibility: z.enum(["private", "public"]) }), output: z.null() },
  shareLink: { input: z.object({ slug }), output: z.object({ shareUrl: z.string() }) },
  deleteSite: { input: z.object({ slug }), output: z.null() },
  /** A link to one file. It works for an hour. */
  fileLink: { input: z.object({ key }), output: z.object({ url: z.string() }) },
  /** The same for a page of pictures, in the order asked. */
  previewLinks: { input: z.object({ keys: z.array(key).max(100) }), output: z.object({ urls: z.array(z.string()) }) },
  deleteFile: { input: z.object({ key }), output: z.null() },
});

const half = <T>(read: Promise<Omit<Half<T>, "error">>): Promise<Half<T>> =>
  read.then(
    (value) => ({ ...value, error: null }),
    (error: unknown) => ({ items: [], cost: null, error: error instanceof Error ? error.message : String(error) }),
  );

export default function sitesPlugin(room: RoomPluginApi): void {
  const { hosting, storage } = room.sdk.cloudroom;
  room.rpc.register(rpcContract, {
    view: async () => {
      const [sites, files] = await Promise.all([
        half(
          hosting({ action: "list", runtimeState: true }).then((reply) => {
            const { sites, cost } = reply as { sites: Site[]; cost?: string };
            return { items: sites, cost: cost ?? null };
          }),
        ),
        half(
          Promise.all([storage({ action: "storage-list" }), storage({ action: "storage-usage" })]).then(([list, usage]) => {
            const { files } = list as { files: StoredFile[] };
            const { stored, burn } = usage as { stored: string; burn: string };
            return {
              items: files.sort((a, b) => b.modified_at.localeCompare(a.modified_at)),
              cost: files.length ? `${stored} ${burn}` : null,
            };
          }),
        ),
      ]);
      return { sites, files };
    },
    setVisibility: async ({ slug, visibility }) => {
      await hosting({ action: "set-visibility", slug, visibility });
      return null;
    },
    shareLink: async ({ slug }) => {
      const { shareUrl } = (await hosting({ action: "share-link", slug })) as { shareUrl: string };
      return { shareUrl };
    },
    deleteSite: async ({ slug }) => {
      await hosting({ action: "delete", slug });
      return null;
    },
    fileLink: async ({ key }) => {
      const { url } = (await storage({ action: "storage-link", key })) as { url: string };
      return { url };
    },
    previewLinks: async ({ keys }) => {
      const { urls } = (await storage({ action: "storage-links", keys })) as { urls: string[] };
      return { urls };
    },
    deleteFile: async ({ key }) => {
      await storage({ action: "storage-delete", key });
      return null;
    },
  });
}
