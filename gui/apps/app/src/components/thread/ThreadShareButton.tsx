import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@cloudroom/shared-ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { isLastInputKeyboard } from "@cloudroom/shared-ui/overlay-trigger";
import { Popover, PopoverContent, PopoverTrigger } from "@cloudroom/shared-ui/popover";
import { ActionMenuItem } from "@/components/ui/action-menu-items";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { HOSTING_PRICE, useRunning, useThreadSite } from "@/hooks/useThreadSite";
import { useAppNavigationHost } from "@/lib/shell/navigation";
import { fetchWithAppSurface } from "@/lib/shell/surface";
import { copyToClipboardWithToast } from "@/lib/composer/clipboard";
import {
  getMutationErrorMessage,
  showMutationErrorToast,
} from "@/lib/display/errors";
import { nativeApp } from "@/lib/native-app";
import { formatRelativeTime } from "@/lib/threads/time";
import { sdk } from "@/lib/net/sdk";

/** The iOS share symbol (a box with an arrow up), which our icon set doesn't have. */
const ShareGlyph = () => (
  <svg data-icon-root="" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 3v12" /><path d="M8 7l4-4 4 4" /><path d="M8 10H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7a2 2 0 0 0-2-2h-2" />
  </svg>
);

/** Counts a click for our usage events (docs/scopes/thread-share-links.md#tracking). Never blocks or fails the click. */
const clicked = (threadId: string, action: "opened" | "copied") => void fetchWithAppSurface(`/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/share`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }),
}).catch(() => {});

/** `save` makes the link or updates it. */
type ChatAction = "save" | "stop" | "auto-on" | "auto-off";
const address = (url: string) => url.replace(/^https?:\/\/(www\.)?/, "");

/** One thing to share: what it is, its link or what went wrong, and its buttons. */
function Row({ icon, title, tag, line, error, children }: { icon: IconName; title: string; tag?: string; line: string; error: Error | null; children: ReactNode }) {
  const text = error ? getMutationErrorMessage({ error, fallbackMessage: "Request failed" }) : line;
  return (
    <div role="group" aria-label={title} className="flex items-center gap-3 p-2">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-foreground/[0.08]"><Icon name={icon} className="size-[18px] text-foreground/80" /></span>
      <div className="grid min-w-0 flex-1 gap-0.5">
        <p className="flex items-baseline gap-1.5 text-[13px] font-medium">{title}{tag ? <span className="text-[11px] font-normal text-muted-foreground">{tag}</span> : null}</p>
        {/* A long address is cut off. A sentence never is: it may name the price. */}
        <p role={error ? "alert" : undefined} title={text} className={cn("text-xs", error ? "text-destructive" : "text-muted-foreground", !text.includes(" ") && "truncate")}>{text}</p>
      </div>
      <div className="flex shrink-0 items-center gap-1">{children}</div>
    </div>
  );
}

/** Gray, or white for the one we'd like them to try. It keeps its width, and the focus while it's busy. */
function RowButton({ white, busy, onClick, children }: { white?: boolean; busy?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <Button
      type="button"
      variant="secondary"
      aria-disabled={busy}
      onClick={() => { if (!busy) onClick(); }}
      className={cn(
        "h-8 w-[92px] gap-1.5 px-0 text-xs focus-visible:ring-foreground/35 aria-disabled:cursor-default aria-disabled:opacity-60 max-md:pointer-coarse:h-10 [&_[data-icon-root]]:size-3.5",
        white
          ? "bg-foreground text-background hover:bg-foreground/90 dark:bg-[#f3f3f3] dark:text-[#111] dark:hover:bg-[#f3f3f3]/90"
          : "bg-foreground/[0.1] text-foreground hover:bg-foreground/[0.15]",
      )}
    >
      {children}
    </Button>
  );
}

const CopyLabel = ({ copied }: { copied: boolean }) => <><Icon name={copied ? "Check" : "Copy"} />{copied ? "Copied" : "Copy"}</>;

function RowMenu({ label, onOpenChange, children }: { label: string; onOpenChange?: () => void; children: ReactNode }) {
  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="icon" aria-label={label} className="size-8 text-muted-foreground focus-visible:ring-foreground/35 max-md:pointer-coarse:size-10"><Icon name="MoreHorizontal" /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" mobileTitle={label} mobileClassName="border-menu-border">{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Update, and when that last happened. */
function UpdateItem({ label = "Update", at, disabled, onSelect }: { label?: string; at?: string; disabled: boolean; onSelect: () => void }) {
  return (
    <ActionMenuItem surface="dropdown" icon="RotateCcw" disabled={disabled} onSelect={onSelect}>
      {label}{at ? <span className="ml-auto pl-4 text-muted-foreground">{formatRelativeTime({ timestamp: Date.parse(at), now: Date.now() })}</span> : null}
    </ActionMenuItem>
  );
}

const SITE_TAGS = { public: "Public", private: "Only you", grace: "Pauses soon", paused: "Paused", killed: "Offline" };

function SiteRow({ site: { online, ready, hasFolder, run, doing, error }, copied, onCopy }: { site: ReturnType<typeof useThreadSite>; copied: boolean; onCopy: (url: string) => void }) {
  const { openUrl } = useAppNavigationHost();
  // When Delete was first clicked. The next click deletes, unless it's the second half of a double-click.
  const [deleteAsked, setDeleteAsked] = useState(0);
  const busy = doing !== undefined, publish = () => run("publish");
  if (!online) {
    return (
      <Row icon="Globe" title="The site" line={ready ? HOSTING_PRICE : `Needs a build. ${HOSTING_PRICE}`} error={error}>
        <RowButton white busy={busy} onClick={publish}>{ready ? (doing === "publish" ? "Publishing…" : "Publish") : doing === "publish" ? "Asking…" : "Ask agent"}</RowButton>
      </Row>
    );
  }
  const { url, visibility, status, updatedAt } = online;
  const state = status === "active" ? visibility : status;
  const line = doing === "publish" ? "Updating…"
    : doing === "delete" ? "Deleting…"
    : doing ? "Saving…"
    : status === "paused" ? "Add credits to bring it back"
    : status === "killed" ? "Turned off by Cloudroom"
    : address(url);
  return (
    <Row icon="Globe" title="The site" tag={state && SITE_TAGS[state]} line={line} error={error}>
      <RowButton onClick={() => onCopy(url)}><CopyLabel copied={copied} /></RowButton>
      <RowMenu label="Site options" onOpenChange={() => setDeleteAsked(0)}>
        <ActionMenuItem surface="dropdown" icon="ArrowUpRight" onSelect={() => openUrl({ url })}>Open</ActionMenuItem>
        {hasFolder ? <UpdateItem label={ready ? "Update" : "Ask agent to update"} at={updatedAt} disabled={busy} onSelect={publish} /> : null}
        {visibility ? (
          <ActionMenuItem surface="dropdown" icon={visibility === "public" ? "Lock" : "Globe"} disabled={busy} onSelect={() => run(visibility === "public" ? "private" : "public")}>
            {visibility === "public" ? "Make private" : "Make public"}
          </ActionMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        <ActionMenuItem surface="dropdown" icon="Trash2" variant="destructive" disabled={busy} onSelect={(event) => {
          if (deleteAsked && Date.now() - deleteAsked > 500) return run("delete");
          event.preventDefault();
          if (!deleteAsked) setDeleteAsked(Date.now());
        }}>
          {deleteAsked ? "Really delete?" : "Delete site"}
        </ActionMenuItem>
      </RowMenu>
    </Row>
  );
}

/** Shares the chat and the site it built, each in its own row. Neutral on purpose: David wants no lime here
 *  (docs/scopes/hosting-offering.md#share-menu). */
export function ThreadShareButton({ threadId }: { threadId: string }) {
  const [open, setOpen] = useState(false);
  // Read when a request ends. `open` won't do: the click that leaves this chat closes the menu too, and a hidden chat never renders that.
  const openNow = useRef(false), isOpen = () => openNow.current;
  const show = (next: boolean) => { openNow.current = next; setOpen(next); };
  useEffect(() => () => { openNow.current = false; setOpen(false); }, []);
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);
  const native = nativeApp();
  // The link's own button says it was copied. A toast says so when that button isn't there.
  const copy = (url: string) => void copyToClipboardWithToast(url, { successMessage: isOpen() && !native ? null : "Link copied" }).then((done) => { if (done) setCopied(url); });
  const site = useThreadSite(threadId, { open, isOpen, close: () => show(false), copy });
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
  const link = share.data ?? null;
  const mutationKey = ["cloudroom-share-chat", threadId];
  const doing = useRunning<ChatAction>(mutationKey);
  const run = useMutation({
    mutationKey,
    // The row says what went wrong. A closed menu can't, so then it's a toast.
    meta: { showErrorToast: false },
    onError: (error, action) => {
      if (!isOpen()) showMutationErrorToast({ error, fallbackMessage: `The link could not be ${action === "stop" ? "turned off" : link ? "updated" : "created"}` });
    },
    mutationFn: async (action: ChatAction) => {
      if (action === "save") return sdk.cloudroom.shareThread(threadId);
      if (action !== "stop") return sdk.cloudroom.setShareAutoUpdate(threadId, action === "auto-on");
      await sdk.cloudroom.stopSharingThread(threadId);
      return null;
    },
    onSuccess: (value) => {
      client.setQueryData(queryKey, value);
      if (link || !value) return;
      // The native app opens its share sheet, which has Copy too; elsewhere the link is copied.
      if (native) void native.share({ url: value.url });
      else copy(value.url);
    },
  });
  const busy = doing === "save" || doing === "stop";
  const updates = doing === "auto-on" || (doing !== "auto-off" && Boolean(link?.autoUpdate));
  const copyLink = (url: string) => { copy(url); clicked(threadId, "copied"); };
  return (
    <Popover open={open} onOpenChange={(next) => {
      show(next);
      if (!next) return;
      clicked(threadId, "opened");
      if (run.isError) run.reset();
      site.clearError();
    }}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={cn("h-7 gap-1.5 px-2 text-xs focus-visible:ring-foreground/35", link ? "text-foreground" : "text-muted-foreground hover:text-foreground")}
          aria-label={link ? "Shared. Manage share link" : "Share thread"}
          onPointerEnter={site.preload}
        >
          <Icon name="Link" className="size-3.5" />
          {/* A phone's header keeps its room for the title. */}
          <span className="max-md:pointer-coarse:hidden">{link ? "Shared" : "Share"}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={6} aria-label="Share" mobileTitle="Share" mobileClassName="border-menu-border" className="w-[392px] max-md:px-2 md:rounded-xl md:border-menu-border md:bg-menu-surface md:p-1.5 md:shadow-menu"
        // Opened with the mouse, the first button gets no focus outline. Tab still starts there.
        onOpenAutoFocus={(event) => { if (!isLastInputKeyboard()) { event.preventDefault(); (event.currentTarget as HTMLElement).focus(); } }}
      >
        {link ? (
          <Row icon="MessageSquare" title="This chat" tag={updates ? "Auto-updates" : "Read-only"} line={doing === "save" ? "Updating…" : doing === "stop" ? "Stopping…" : address(link.url)} error={run.error}>
            <RowButton busy={doing === "stop"} onClick={() => { if (native) void native.share({ url: link.url }); else copyLink(link.url); }}>
              {native ? <><ShareGlyph />Share</> : <CopyLabel copied={copied === link.url} />}
            </RowButton>
            <RowMenu label="Chat link options">
              {native ? <ActionMenuItem surface="dropdown" icon="Copy" onSelect={() => copyLink(link.url)}>Copy link</ActionMenuItem> : null}
              {link.canUpdate === false ? <DropdownMenuLabel className="font-normal">Updates from the computer that started it</DropdownMenuLabel> : (
                <>
                  <UpdateItem at={link.updatedAt} disabled={busy} onSelect={() => run.mutate("save")} />
                  <DropdownMenuCheckboxItem className="gap-2" checked={updates} disabled={busy} onSelect={(event) => event.preventDefault()} onCheckedChange={(enabled) => run.mutate(enabled ? "auto-on" : "auto-off")}>
                    <Icon name="ArrowReloadHorizontal" className="size-4" />Auto-update after replies
                  </DropdownMenuCheckboxItem>
                </>
              )}
              <DropdownMenuSeparator />
              <ActionMenuItem surface="dropdown" icon="EyeOff" variant="destructive" disabled={busy} onSelect={() => run.mutate("stop")}>Stop sharing</ActionMenuItem>
            </RowMenu>
          </Row>
        ) : (
          // The tag is the warning that later replies reach the link too (ADR 20261130-225700).
          <Row icon="MessageSquare" title="This chat" tag={signedIn ? "Auto-updates" : undefined} line={signedIn ? "Messages only, secrets removed" : "Sign in to Cloudroom to share it"} error={run.error}>
            {signedIn ? <RowButton busy={busy || share.isPending} onClick={() => run.mutate("save")}>{doing === "save" ? "Creating…" : "Create link"}</RowButton> : null}
          </Row>
        )}
        {site.found ? (
          <>
            <div className="mx-2 h-px bg-foreground/[0.08]" />
            <SiteRow site={site} copied={copied !== null && copied === site.online?.url} onCopy={copy} />
          </>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
