import { useEffect } from "react";
import { useAtom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import type {
  WorkspaceOpenTarget,
  WorkspaceOpenTargetCapabilities,
} from "@cloudroom/host-daemon-contract";
import { createNullableLocalStorageEnumStorage } from "@/lib/settings/storage";

export type StoredWorkspaceOpenTargetPreference = string | null;
export type WorkspaceOpenTargetCapability =
  keyof WorkspaceOpenTargetCapabilities;
export type WorkspaceOpenTargetContextKind = "local" | "remote-ssh";

interface TargetChoice {
  targets: WorkspaceOpenTarget[];
  preferredTargetId: StoredWorkspaceOpenTargetPreference;
  contextKind?: WorkspaceOpenTargetContextKind;
}

const DEFAULT_APP_ID = "default-app";

/** Ids that changed: old saved id → today's id. */
const RENAMED_TARGET_IDS = new Map([["windsurf", "devin-desktop"]]);

/** Documents the OS shows itself. It never runs one of these. */
const DOCUMENT_FILE =
  /[^/\\]\.(?:avif|bmp|csv|docx?|gif|hei[cf]|jpe?g|key|mov|mp[34]|numbers|pages|pdf|png|pptx?|svg|tiff?|web[mp]|xlsx?|zip)$/iu;

const createTargetAtom = (storageKey: string) =>
  atomWithStorage<StoredWorkspaceOpenTargetPreference>(
    storageKey,
    null,
    createNullableLocalStorageEnumStorage(
      (value): value is string => value !== "",
    ),
    { getOnInit: true },
  );

const folderTargetAtom = createTargetAtom("room.workspaceOpenTarget");
const fileTargetAtom = createTargetAtom("room.fileOpenTarget");

export function supportsWorkspaceOpenTargetCapability(args: {
  target: WorkspaceOpenTarget;
  capability: WorkspaceOpenTargetCapability;
  contextKind?: WorkspaceOpenTargetContextKind;
}): boolean {
  const { target, capability, contextKind } = args;
  const capabilities =
    contextKind === "remote-ssh"
      ? target.remoteSshCapabilities
      : target.capabilities;
  return capabilities?.[capability] === true;
}

/** `usable` has the targets that can do the action, best first. */
function pickTarget(
  { targets, preferredTargetId }: TargetChoice,
  usable: WorkspaceOpenTarget[],
): WorkspaceOpenTarget | null {
  const saved = targets.find(({ id }) => id === preferredTargetId);
  if (saved && usable.includes(saved)) return saved;
  const isGone = preferredTargetId !== null && !saved;
  const fallback = isGone && usable.find(({ id }) => id === DEFAULT_APP_ID);
  return fallback || (usable[0] ?? null);
}

export const resolvePreferredWorkspaceOpenTarget = (
  args: TargetChoice & { capability: WorkspaceOpenTargetCapability },
): WorkspaceOpenTarget | null =>
  pickTarget(
    args,
    args.targets.filter((target) =>
      supportsWorkspaceOpenTargetCapability({ ...args, target }),
    ),
  );

export function resolvePreferredWorkspaceOpenFileTarget(
  args: TargetChoice & { path: string; lineNumber?: number | null },
): WorkspaceOpenTarget | null {
  const { contextKind, lineNumber = null, path } = args;
  const isDocument = DOCUMENT_FILE.test(path);
  // The default app lets the OS pick what handles a file, and some files the OS runs.
  const targets = args.targets.filter(
    ({ kind }) => isDocument || kind !== "default-app",
  );
  const documentKinds = isDocument ? ["native-app", "default-app"] : [];
  const ranking: string[] =
    lineNumber === null
      ? [...documentKinds, "editor", "terminal", "native-app"]
      : ["editor", "terminal"];
  const rank = ({ kind = "editor" }: WorkspaceOpenTarget) =>
    ranking.includes(kind) ? ranking.indexOf(kind) : ranking.length;
  const usable = targets
    .filter((target) =>
      supportsWorkspaceOpenTargetCapability({
        capability: "openFile",
        contextKind,
        target,
      }),
    )
    .sort((a, b) => rank(a) - rank(b));
  return pickTarget({ ...args, targets }, usable);
}

/** The saved choice, repaired when its target was renamed or is gone. */
function useTargetPreference(
  preferenceAtom: typeof folderTargetAtom,
  targets: WorkspaceOpenTarget[] = [],
) {
  const [savedId, setSavedId] = useAtom(preferenceAtom);
  const isAvailable = (id: string | undefined) =>
    targets.some((target) => target.id === id);
  const renamedId = RENAMED_TARGET_IDS.get(savedId ?? "");
  const repairedId =
    savedId === null
      ? undefined
      : isAvailable(renamedId)
        ? renamedId
        : !isAvailable(savedId) && isAvailable(DEFAULT_APP_ID)
          ? DEFAULT_APP_ID
          : undefined;
  useEffect(() => {
    if (repairedId !== undefined) setSavedId(repairedId);
  }, [repairedId, setSavedId]);
  return [savedId, setSavedId] as const;
}

export const useWorkspaceOpenTargetPreference = (
  targets?: WorkspaceOpenTarget[],
) => useTargetPreference(folderTargetAtom, targets);

export const useFileOpenTargetPreference = (targets?: WorkspaceOpenTarget[]) =>
  useTargetPreference(fileTargetAtom, targets);
