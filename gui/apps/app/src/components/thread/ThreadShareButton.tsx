import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "@cloudroom/shared-ui/popover";
import { Switch } from "@cloudroom/shared-ui/switch";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { fetchWithAppSurface } from "@/lib/app-surface";
import { copyToClipboardWithToast } from "@/lib/clipboard";
import { nativeApp } from "@/lib/native-app";
import { formatRelativeTime } from "@/lib/relative-time";
import { sdk } from "@/lib/sdk";

/** Counts a click for our usage events (docs/scopes/thread-share-links.md#tracking). Never blocks or fails the click. */
/** The iOS share symbol (a box with an arrow up), which our icon set doesn't have. */
const ShareGlyph = () => (
  <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 3v12" /><path d="M8 7l4-4 4 4" /><path d="M8 10H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7a2 2 0 0 0-2-2h-2" />
  </svg>
);

const clicked = (threadId: string, action: "opened" | "copied") => void fetchWithAppSurface(`/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/share`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }),
}).catch(() => {});

const PROMISES = ["Messages only. No tool output or files.", "Secrets and API keys removed.", "Hidden from search engines."];

export function ThreadShareButton({ threadId }: { threadId: string }) {
  const [open, setOpen] = useState(false);
  const client = useQueryClient();
  const queryKey = ["cloudroom-thread-share", threadId];
  const share = useQuery({ queryKey, queryFn: ({ signal }) => sdk.cloudroom.threadShare(threadId, signal) });
  // A Cloud thread's share lives on the website (#237): read once each time the menu opens, never on thread open.
  useQuery({
    queryKey: [...queryKey, "website"],
    enabled: open,
    staleTime: 0,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const value = await sdk.cloudroom.threadShare(threadId, signal, true);
      client.setQueryData(queryKey, value);
      return value;
    },
  });
  const signedIn = Boolean(useCloudroomAccount().data?.account);
  const copy = (url: string) => void copyToClipboardWithToast(url, { successMessage: "Link copied" });
  const save = useMutation({
    mutationFn: () => sdk.cloudroom.shareThread(threadId),
    onSuccess: (value) => {
      const created = !share.data;
      client.setQueryData(queryKey, value);
      // The native app opens its share sheet, which has Copy too; elsewhere the link is copied.
      const shareSheet = nativeApp();
      if (created) {
        if (shareSheet) void shareSheet.share({ url: value.url });
        else copy(value.url);
      }
    },
  });
  const autoUpdate = useMutation({
    mutationFn: (enabled: boolean) => sdk.cloudroom.setShareAutoUpdate(threadId, enabled),
    onSuccess: (value) => client.setQueryData(queryKey, value),
  });
  const stop = useMutation({
    mutationFn: () => sdk.cloudroom.stopSharingThread(threadId),
    onSuccess: () => client.setQueryData(queryKey, null),
  });
  const link = share.data ?? null;
  const native = nativeApp();
  const error = save.error ?? autoUpdate.error ?? stop.error;
  const busy = save.isPending || autoUpdate.isPending || stop.isPending;
  return (
    <Popover open={open} onOpenChange={(next) => { setOpen(next); if (next) clicked(threadId, "opened"); else { save.reset(); autoUpdate.reset(); stop.reset(); } }}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={cn("h-7 gap-1.5 px-2 text-xs", link ? "text-primary-text" : "text-muted-foreground hover:text-foreground")}
          aria-label={link ? "Shared. Manage share link" : "Share thread"}
        >
          <Icon name="Link" className="size-3.5" />
          {/* A phone's header keeps its room for the title. */}
          <span className="max-md:pointer-coarse:hidden">{link ? "Shared" : "Share"}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={6} mobileTitle="Share link" className="w-80 p-4">
        <div className="grid gap-3">
          <div>
            <p className="flex items-center gap-2 text-sm font-medium"><Icon name="Link" className="size-4" />Share link</p>
            <p className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground"><Icon name="Globe" className="size-3.5" />Anyone with the link can view it.</p>
          </div>
          {link && native ? (
            // The native app (phone roadmap Phase 5c): one share button, the link as a quiet line, Copy as a small extra.
            <div className="grid gap-2">
              <p className="truncate text-xs text-muted-foreground" title={link.url}>{link.url.replace(/^https?:\/\/(www\.)?/, "")}</p>
              <Button type="button" className="h-10 w-full gap-2" onClick={() => void native.share({ url: link.url })}><ShareGlyph />Share…</Button>
              <button type="button" className="justify-self-center text-xs text-muted-foreground hover:text-foreground" onClick={() => { copy(link.url); clicked(threadId, "copied"); }}>Copy link</button>
            </div>
          ) : link ? (
            <div className="flex gap-2">
              <input
                readOnly
                value={link.url.replace(/^https?:\/\/(www\.)?/, "")}
                aria-label="Share link"
                onFocus={(event) => event.currentTarget.select()}
                className="h-8 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2 text-xs text-foreground outline-none"
              />
              <Button type="button" size="sm" className="h-8 gap-1.5" onClick={() => { copy(link.url); clicked(threadId, "copied"); }}><Icon name="Copy" className="size-3.5" />Copy</Button>
            </div>
          ) : null}
          <ul className="grid gap-1.5">
            {PROMISES.map((promise) => (
              <li key={promise} className="flex items-center gap-2 text-xs text-muted-foreground"><Icon name="Check" className="size-3.5 shrink-0 text-primary-text" />{promise}</li>
            ))}
            {!link ? (
              <li className="flex items-center gap-2 text-xs text-muted-foreground"><Icon name="Check" className="size-3.5 shrink-0 text-primary-text" />Future replies update this link until you turn it off.</li>
            ) : null}
          </ul>
          {error ? <p className="text-xs text-destructive">{error.message}</p> : null}
          {link ? (
            <>
              {link.canUpdate === false ? (
                <p className="text-xs text-muted-foreground">Updates from the computer that started it.</p>
              ) : (
                <label className="flex items-center justify-between gap-2 text-xs">
                  <span className="text-foreground">Auto-update after replies</span>
                  <Switch
                    checked={Boolean(link.autoUpdate)}
                    disabled={busy}
                    aria-label="Auto-update share link after replies"
                    onCheckedChange={(enabled) => autoUpdate.mutate(enabled)}
                  />
                </label>
              )}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border pt-3 text-xs">
                <span className="text-muted-foreground">
                  {link.canUpdate === false || link.autoUpdate ? "Updated" : "Snapshot from"} {formatRelativeTime({ timestamp: Date.parse(link.updatedAt), now: Date.now() })}
                </span>
                {link.canUpdate === false ? null : (
                  <button type="button" disabled={busy} onClick={() => save.mutate()} className="flex items-center gap-1 text-foreground hover:underline disabled:opacity-50">
                    <Icon name="RotateCcw" className="size-3" />{save.isPending ? "Updating…" : "Update"}
                  </button>
                )}
                <button type="button" disabled={busy} onClick={() => stop.mutate()} className="ml-auto text-destructive hover:underline disabled:opacity-50">
                  {stop.isPending ? "Stopping…" : "Stop sharing"}
                </button>
              </div>
            </>
          ) : signedIn ? (
            <Button type="button" disabled={busy || share.isPending} onClick={() => save.mutate()}>{save.isPending ? "Creating link…" : "Create link"}</Button>
          ) : (
            <p className="text-xs text-muted-foreground">Sign in to Cloudroom to share threads.</p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
