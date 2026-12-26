import path from "node:path";
import { defineRpcContract, type RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import { TURN_ENDED } from "./shared.js";

const sourceSchema = z.object({
  kind: z.enum(["workspace", "host", "thread-storage"]),
  threadId: z.string().nullable(),
  environmentId: z.string().nullable(),
  projectId: z.string().nullable(),
  experimental_hostId: z.string().optional(),
});
const fileSchema = z.object({ path: z.string().min(1), source: sourceSchema });
type FileRef = z.infer<typeof fileSchema>;

export const rpcContract = defineRpcContract({
  canSave: { input: fileSchema, output: z.boolean() },
  save: {
    input: fileSchema.extend({
      base64: z.string(),
      /** The version the edits are based on. */
      expectedSha256: z.string().nullable(),
    }),
    /** False: the file is newer than that, so nothing was written. */
    output: z.boolean(),
  },
});

/** The path rules of the computer the file is on, which may not be this one. */
const pathsOf = (file: string): path.PlatformPath =>
  /^(?:[A-Za-z]:[\\/]|\\\\)/.test(file) ? path.win32 : path.posix;
const joinAny = (root: string, file: string): string =>
  pathsOf(root).join(root, file);

/** What a pill in the chat box stands for. The app packs it, so nothing has to be looked up again. */
const pillSchema = z.object({
  file: z.string().max(4000),
  part: z.string().max(500),
  size: z.string().max(100),
  center: z.string().max(100),
  color: z.string().max(20).nullable(),
  isUnsaved: z.boolean().optional(),
});

export default function editor3d(room: RoomPluginApi): void {
  /** Null when the file can't be saved in place: not a .glb, or no copy on a computer, as in a Cloud thread. */
  async function locate({ path: file, source }: FileRef) {
    if (!/\.glb$/i.test(file)) return null;
    const { threadId, environmentId, projectId, experimental_hostId } = source;
    if (threadId) {
      const thread = await room.sdk.threads.get({ threadId });
      if (thread.executionTarget === "cloud") return null;
    }
    if (source.kind === "thread-storage") {
      if (!threadId) return null;
      const { hostId, storageRootPath: rootPath } =
        await room.sdk.threads.storageLocation({ threadId });
      return { hostId, rootPath, path: joinAny(rootPath, file) };
    }
    if (environmentId) {
      const { hostId, path: rootPath } = await room.sdk.environments.get({
        environmentId,
      });
      const host = hostId ? { hostId } : {};
      if (source.kind === "host")
        return { ...host, rootPath: pathsOf(file).dirname(file), path: file };
      return rootPath
        ? { ...host, rootPath, path: joinAny(rootPath, file) }
        : null;
    }
    if (source.kind !== "workspace" || !projectId) return null;
    const { sources } = await room.sdk.projects.get({ projectId });
    const checkout = experimental_hostId
      ? sources.find(({ hostId }) => hostId === experimental_hostId)
      : (sources.find(({ isDefault }) => isDefault) ?? sources[0]);
    if (!checkout) return null;
    return {
      hostId: checkout.hostId,
      rootPath: checkout.path,
      path: joinAny(checkout.path, file),
    };
  }

  room.rpc.register(rpcContract, {
    canSave: async (file) => (await locate(file)) !== null,
    async save({ base64, expectedSha256, ...file }) {
      const target = await locate(file);
      // How every .glb starts, so nothing else can ever replace a user's file.
      if (!target || !base64.startsWith("Z2xURgIAAA"))
        throw new Error("This file can't be saved in place.");
      const { outcome } = await room.sdk.files.write({
        ...target,
        content: base64,
        contentEncoding: "base64",
        expectedSha256,
      });
      return outcome === "written";
    },
  });

  // A panel can't see when a turn ends, so it hears it from here and looks at its file once. No polling.
  const turnEnded = ({ thread }: { thread: { id: string } }) =>
    room.realtime.publish(TURN_ENDED, { threadId: thread.id });
  room.events.on("thread.idle", turnEnded);
  room.events.on("thread.failed", turnEnded);

  room.ui.registerMentionProvider({
    id: "part",
    label: "3D part",
    triggers: [],
    search: () => [],
    resolve(itemId) {
      const { file, part, size, center, color, isUnsaved } = pillSchema.parse(
        JSON.parse(itemId),
      );
      return {
        context: [
          `The user points at the part ${JSON.stringify(part)} in the 3D model ${JSON.stringify(file)}, open in the 3D Editor.`,
          `Size: ${size}. Center: ${center}. Y is up.${color ? ` Color: ${color}.` : ""}`,
          ...(isUnsaved
            ? ["They have edits in the editor that are not in the file yet."]
            : []),
          "If you change the model, keep the other parts and all names. The panel shows the new version when you finish.",
        ].join("\n"),
      };
    },
  });
}
