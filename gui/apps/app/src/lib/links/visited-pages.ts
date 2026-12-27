import { useAtom } from "jotai";
import { atom } from "jotai/vanilla";
import { atomWithStorage } from "jotai/utils";
import { z } from "zod";
import { atomFamily } from "@/lib/atom-family";
import { createJsonLocalStorage } from "@/lib/settings/storage";

const MAX_ENTRIES = 24;

const historySchema = z.array(
  z.object({
    url: z.string(),
    title: z.string().nullable(),
    visitedAt: z.number(),
  }),
);

export type BrowserHistoryEntry = z.infer<typeof historySchema>[number];

export const getBrowserHistoryStorageKey = (threadId: string): string =>
  `room.thread.browserHistory-${encodeURIComponent(threadId.trim())}-1`;

const historyStorage = createJsonLocalStorage<readonly BrowserHistoryEntry[]>(
  (value): value is BrowserHistoryEntry[] =>
    historySchema.safeParse(value).success,
);

const historyAtoms = atomFamily((threadId: string) =>
  atomWithStorage<readonly BrowserHistoryEntry[]>(
    getBrowserHistoryStorageKey(threadId),
    [],
    historyStorage,
    { getOnInit: true },
  ),
);

type HistoryUpdate = (
  entries: readonly BrowserHistoryEntry[],
) => readonly BrowserHistoryEntry[];

/** Without a thread nothing is remembered. */
const noHistoryAtom = atom(
  (): readonly BrowserHistoryEntry[] => [],
  (_get, _set, _update: HistoryUpdate) => {},
);

/** The pages opened in a thread's built-in browser, newest first. */
export function useBrowserHistory(threadId: string | null | undefined) {
  const [entries, setEntries] = useAtom(
    threadId?.trim() ? historyAtoms(threadId) : noHistoryAtom,
  );
  return {
    entries,
    recordVisit: ({ url, title }: { url: string; title: string | null }) => {
      if (url === "") return;
      setEntries((current) =>
        [
          { url, title, visitedAt: Date.now() },
          ...current.filter((entry) => entry.url !== url),
        ].slice(0, MAX_ENTRIES),
      );
    },
    clear: () => setEntries(() => []),
  };
}
