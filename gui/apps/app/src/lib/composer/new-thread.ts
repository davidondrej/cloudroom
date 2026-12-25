// What the new-thread page starts with: project, section, focus and environment.
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import { atom, useAtom, useSetAtom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { createTabScopedStorage } from "@/lib/settings/storage";

/** Saved per tab, so two windows can start threads in different projects. */
export const rootComposeProjectIdAtom = atomWithStorage<string>(
  "room.root-compose.project-id",
  PERSONAL_PROJECT_ID,
  createTabScopedStorage<string>(
    {
      parse: (storedValue, initialValue) => storedValue || initialValue,
      serialize: (projectId) => projectId,
    },
    { persistInitialValue: true },
  ),
  { getOnInit: true },
);
export const useRootComposeProjectId = () => useAtom(rootComposeProjectIdAtom);
export const useSetRootComposeProjectId = () =>
  useSetAtom(rootComposeProjectIdAtom);

/** One request to open the page. A new `seq` makes the same request count again. */
export const rootComposeIntentAtom = atom<{
  seq: number;
  sectionId: string | null;
  focusPrompt: boolean;
} | null>(null);

let lastIntentSeq = 0;

export function useSetRootComposeIntent() {
  const setIntent = useSetAtom(rootComposeIntentAtom);
  return (
    options: { sectionId?: string | null; focusPrompt?: boolean } = {},
  ): void => {
    lastIntentSeq += 1;
    setIntent({
      seq: lastIntentSeq,
      sectionId: options.sectionId?.trim() || null,
      focusPrompt: options.focusPrompt ?? true,
    });
  };
}

const reuseEnvironmentIdAtom = atom<string | null>(null);
export const useRootComposeReuseEnvironment = () =>
  useAtom(reuseEnvironmentIdAtom);

const warnedOptions = new Set<string>();

/** Route state for a plugin that opens the page. Warns once per option Cloudroom can't apply yet. */
export function pluginComposeRouteState(
  pluginId: string | null,
  method: string,
  options: {
    sectionId?: string | null;
    pinned?: boolean;
    environmentId?: string;
    hostId?: string;
  },
): { sectionId?: string | null; reuseEnvironmentId?: string } {
  const { sectionId, pinned, environmentId, hostId } = options;
  const ignored = {
    pinned: Boolean(pinned),
    hostId: Boolean(hostId && !environmentId),
  };
  for (const [option, isIgnored] of Object.entries(ignored)) {
    const key = `${pluginId}:${method}:${option}`;
    if (!isIgnored || warnedOptions.has(key)) continue;
    warnedOptions.add(key);
    console.warn(
      `plugin ${pluginId}: ${method} option "${option}" ignored — not supported in Cloudroom yet`,
    );
  }
  return {
    ...(sectionId === undefined ? {} : { sectionId }),
    ...(environmentId ? { reuseEnvironmentId: environmentId } : {}),
  };
}
