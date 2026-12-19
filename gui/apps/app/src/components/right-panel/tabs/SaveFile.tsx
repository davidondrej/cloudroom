import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ThreadFileSave } from "@cloudroom/sdk";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "@cloudroom/shared-ui/popover";
import { macIsOff } from "@/cloud/cloud-mode";
import { useStoringAccount } from "@/hooks/queries/cloudroom-queries";
import { useThread } from "@/hooks/queries/thread-queries";
import { useThisComputer } from "@/hooks/useHostDaemon";
import { getMutationErrorMessage } from "@/lib/mutation-errors";
import { inNativeApp } from "@/lib/native-app";
import { getRoomDesktopInfo } from "@/lib/room-desktop";
import { sdk } from "@/lib/sdk";
import { openUrlInExternalBrowser } from "@/lib/url-open-routing";
import { LINE, RING, WHITE } from "./PublishSite";

/** The website's price (web/lib/credits.ts). */
const CREDITS_PER_GB_MONTH = 60;

/** A chat's file, by its full path. */
export interface SaveTarget {
  threadId: string;
  path: string;
}

/** Set for accounts that can store files. Not in the native app, which may not show a price, nor while the computer that
 *  does the saving is off. */
export function useSaveTarget(threadId: string | null | undefined, path: string | null): SaveTarget | undefined {
  const account = useStoringAccount();
  return account && threadId && path && !inNativeApp() && !macIsOff() ? { threadId, path } : undefined;
}

function price(size: number | null): string {
  if (size === null) return `${CREDITS_PER_GB_MONTH} credits per GB a month`;
  const credits = (size / 1e9) * CREDITS_PER_GB_MONTH, about = Math.round(credits);
  return credits < 1 ? "Under 1 credit a month" : `About ${about.toLocaleString("en-US")} ${about === 1 ? "credit" : "credits"} a month`;
}

function Ring({ percent }: { percent: number }) {
  return (
    <svg data-icon-root="" viewBox="0 0 16 16" fill="none" strokeWidth="2.2" className="size-3! shrink-0 -rotate-90" aria-hidden>
      <circle cx="8" cy="8" r="6" className="stroke-foreground/25" />
      <circle cx="8" cy="8" r="6" pathLength="100" stroke="currentColor" strokeDasharray={`${percent} 100`} />
    </svg>
  );
}

/**
 * The file preview's Save button (docs/scopes/storage-offering.md#save-card): a card to download the file, or to keep it
 * in the account's cloud storage. White and neutral gray on purpose: David wants no lime here.
 */
export function SaveFile({ threadId, path, onDownload }: SaveTarget & { onDownload: () => void }) {
  const client = useQueryClient(), computer = useThisComputer();
  const [open, setOpen] = useState(false);
  const main = useRef<HTMLButtonElement>(null);
  const query = {
    queryKey: ["cloudroom-file-save", threadId, path],
    queryFn: ({ signal }: { signal: AbortSignal }) => sdk.cloudroom.threadFileSave(threadId, path, signal),
  };
  // Asks nothing until the card opens. Then it follows the upload, with the card closed too.
  const { data, refetch } = useQuery({
    ...query,
    staleTime: 0,
    enabled: ({ state }) => open || state.data?.percent != null,
    refetchInterval: ({ state }) => (state.data?.percent != null ? 500 : false),
  });
  const set = (next: Partial<ThreadFileSave>) => client.setQueryData<ThreadFileSave>(query.queryKey, (now) => ({ size: now?.size ?? null, percent: null, key: null, error: null, ...next }));
  const save = useMutation({
    mutationFn: () => sdk.cloudroom.saveThreadFile(threadId, path),
    meta: { showErrorToast: false },
    // A read from before the click would put the old state back.
    onMutate: async () => { await client.cancelQueries({ queryKey: query.queryKey }); set({ percent: 0 }); },
    onSuccess: set,
    onError: (error) => set({ error: getMutationErrorMessage({ error, fallbackMessage: "The file could not be saved. Try again." }) }),
  });
  const { size = null, percent = null, key = null, error = null } = data ?? {};
  const saving = percent !== null;

  // An upload that fails with the card closed opens it, to say why.
  const wasSaving = useRef(false);
  useEffect(() => {
    if (wasSaving.current && !saving && error) setOpen(true);
    wasSaving.current = saving;
  }, [saving, error]);
  // A reply can leave a new version of the file, which isn't saved yet.
  const repliedAt = useThread(threadId).data?.latestAttentionAt;
  const checkedAt = useRef(repliedAt);
  useEffect(() => {
    if (checkedAt.current !== repliedAt && key) void refetch();
    checkedAt.current = repliedAt;
  }, [repliedAt, key, refetch]);

  // The website can end its reason with a link to billing.
  const billing = error?.match(/https:\/\/\S+$/)?.[0];
  // A taken name got a number, like report-2.csv.
  const stored = key?.split("/").at(-1), renamed = stored && stored !== path.split(/[\\/]/).at(-1);
  const facts = [`Any thread can use it${renamed ? ` as ${stored}` : ""}`, "It stays if you delete this thread", `Private to you.${data ? ` ${price(size)}` : ""}`];
  const touch = "max-md:pointer-coarse:h-10";
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" size="sm" onPointerEnter={() => void client.prefetchQuery({ ...query, staleTime: 2_000 })} className={cn("ml-auto h-6 shrink-0 gap-1.5 px-2 font-normal max-md:pointer-coarse:h-9", LINE, RING, !open && (saving || key) ? "text-foreground" : "text-muted-foreground")}>
          {open || (!saving && !key) ? <><Icon name="Download" className="size-3.5!" aria-hidden />Save</>
            : saving ? <><Ring percent={percent} /><span className="tabular-nums">Saving {percent}%</span></>
            : <><Icon name="Check" className="size-3.5!" aria-hidden /><span>Saved<span className="@max-sm/page:hidden"> to cloud storage</span></span></>}
          <Icon name="ChevronDown" className="-mr-0.5 size-3!" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={6} mobileTitle="Save this file" autoFocusRef={main} className="w-72 rounded-xl border-menu-border bg-menu-surface p-3.5 shadow-menu">
        <div className="grid gap-2">
          <Button type="button" variant="outline" size="sm" className={cn("w-full text-foreground", touch, LINE, RING)} onClick={() => { onDownload(); setOpen(false); }}>
            <Icon name="Download" className="size-3.5!" aria-hidden />
            {getRoomDesktopInfo() ? `Download to ${computer}` : "Save to Downloads"}
          </Button>
          <Button ref={main} type="button" size="sm" aria-disabled={saving || key !== null} className={cn("relative w-full overflow-hidden aria-disabled:cursor-default", touch, WHITE)} onClick={() => { if (!saving && !key) save.mutate(); }}>
            {saving ? <span aria-hidden className="absolute inset-y-0 left-0 bg-background/25 dark:bg-black/15" style={{ width: `${percent}%` }} /> : <Icon name={key ? "Check" : "Cloud"} className="size-3.5!" aria-hidden />}
            <span className="relative tabular-nums">{saving ? `Saving ${percent}%` : key ? "Saved to cloud storage" : "Save to cloud storage"}</span>
          </Button>
          {error ? (
            <p role="alert" className="text-xs text-foreground">
              {billing ? `${error.slice(0, -billing.length).replace(/[:\s]+$/, "")}. ` : error}
              {billing ? <button type="button" className="cursor-pointer underline underline-offset-2" onClick={() => void openUrlInExternalBrowser(billing)}>Get credits</button> : null}
            </p>
          ) : null}
          <ul className="mt-1.5 grid gap-1.5">
            {facts.map((fact) => (
              <li key={fact} className="flex gap-2 text-xs text-muted-foreground"><Icon name="Check" className="mt-px size-3.5 shrink-0 text-foreground" aria-hidden /><span className="min-w-0 break-words">{fact}</span></li>
            ))}
          </ul>
        </div>
      </PopoverContent>
    </Popover>
  );
}
