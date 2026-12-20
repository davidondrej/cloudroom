import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import type { PromptDraftAttachment } from "@cloudroom/client-core";
import {
  formatStoredSize,
  PROMPT_FILE_ATTACHMENT_LIMIT_BYTES,
  PROMPT_IMAGE_ATTACHMENT_LIMIT_BYTES,
  STORED_FILE_LIMIT_BYTES,
} from "@cloudroom/domain";
import { Button } from "@cloudroom/shared-ui/button";
import { WHITE_BUTTON_CLASS } from "@cloudroom/shared-ui/chrome-style-tokens";
import { ConfirmDialog } from "@cloudroom/shared-ui/confirm-dialog";
import { DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@cloudroom/shared-ui/dialog";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "@cloudroom/shared-ui/popover";
import { macIsOff } from "@/cloud/cloud-mode";
import { ProviderIcon } from "@/components/plugin/ProviderIcon";
import { useStoringAccount } from "@/hooks/queries/cloudroom-queries";
import { useSystemProviders } from "@/hooks/queries/system-queries";
import { inNativeApp } from "@/lib/native-app";
import {
  dropStoredUpload,
  monthlyPrice,
  retryStoredUpload,
  splitBillingLink,
  storeForDraft,
  useStoredUploads,
  useWaitsForUpload,
} from "@/lib/stored-uploads";
import { openUrlInExternalBrowser } from "@/lib/url-open-routing";
import { AttachmentChip } from "./AttachmentPreview";
import { PromptAttachmentFailures } from "./PromptBoxView";

// A file too big to attach (docs/scopes/storage-offering.md#too-big-to-attach). In a Cloud thread the app asks whether to
// put it in cloud storage: first if they want it, then why it's worth it and what it costs. Nothing uploads before Confirm.

/** The limit a file is over, in MB. Null when it can be attached. */
export function limitPassed(file: File): number | null {
  const limit = file.type.startsWith("image/") ? PROMPT_IMAGE_ATTACHMENT_LIMIT_BYTES : PROMPT_FILE_ATTACHMENT_LIMIT_BYTES;
  return file.size > limit ? limit / (1024 * 1024) : null;
}

/** Why a file that is over the limit can't come along. With an `offer`, it was too big for storage too. */
export function tooBigReason(limit: number, offer: unknown): string {
  return offer ? `Too big, ${STORED_FILE_LIMIT_BYTES / 1e9}GB max` : `Too big, ${limit}MB max`;
}

export interface TooBigFilesConfig {
  draft: string;
  /** The draft waits for a file, so it can't be sent yet. */
  waiting: boolean;
  /** The chat's agent. Its logo comes first. */
  agent: string | null | undefined;
  /** What the popup asks about. */
  file: File | null;
  onAnswer: (store: boolean) => void;
}

export interface TooBigFiles {
  /** Takes a file over, to ask about it. False when it's too big for storage too. */
  offer: ((file: File) => boolean) | undefined;
  config: TooBigFilesConfig;
}

/** A chat box's offer to store its files that are too big. `offer` is there only when it can: in a Cloud thread, for an
 *  account that can store files, and not in the native app, which may not show prices, nor while the computer is off. */
export function useTooBigFiles({ draft, projectId, agent, cloud, add }: {
  draft: string;
  projectId: string | null | undefined;
  agent: string | null | undefined;
  cloud: boolean;
  add: (attachment: PromptDraftAttachment) => void;
}): TooBigFiles {
  const can = Boolean(useStoringAccount()) && cloud && Boolean(projectId) && !inNativeApp() && !macIsOff();
  const waiting = useWaitsForUpload(draft);
  const [asked, setAsked] = useState<{ draft: string; files: readonly File[] }>({ draft, files: [] });
  const offer = useCallback((file: File) => {
    if (file.size > STORED_FILE_LIMIT_BYTES) return false;
    setAsked((now) => ({ draft, files: now.draft === draft ? [...now.files, file] : [file] }));
    return true;
  }, [draft]);
  const file = (asked.draft === draft && asked.files[0]) || null;
  const onAnswer = useCallback((store: boolean) => {
    if (file && store && projectId) storeForDraft({ draft, projectId, file, add });
    setAsked((now) => ({ ...now, files: now.files.filter((each) => each !== file) }));
  }, [add, draft, file, projectId]);
  const config = useMemo(() => ({ draft, waiting, agent, file, onAnswer }), [agent, draft, file, onAnswer, waiting]);
  return { offer: can ? offer : undefined, config };
}

export function TooBigDialog({ file, agent, onAnswer }: Pick<TooBigFilesConfig, "file" | "agent" | "onAnswer">) {
  return (
    <ConfirmDialog open={file !== null} onOpenChange={(open) => { if (!open) onAnswer(false); }}>
      {file ? <Question key={`${file.name}\0${file.size}`} file={file} agent={agent} onAnswer={onAnswer} /> : null}
    </ConfirmDialog>
  );
}

function Question({ file, agent, onAnswer }: { file: File } & Pick<TooBigFilesConfig, "agent" | "onAnswer">) {
  const [priced, setPriced] = useState(false);
  return (
    <>
      <DialogHeader className="space-y-2">
        <DialogTitle className="text-2xl">File too big</DialogTitle>
        <DialogDescription className="text-[13px] leading-relaxed [overflow-wrap:anywhere]">
          {file.name} is {formatStoredSize(file.size)}, and the limit is {limitPassed(file)} MB. Put it in Cloud Storage and your agent can still use it.
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <DialogClose asChild><Button type="button" variant="secondary">Cancel</Button></DialogClose>
        <Popover open={priced} onOpenChange={setPriced}>
          <PopoverTrigger asChild>
            <Button type="button" className={priced ? "bg-foreground/20 text-foreground hover:bg-foreground/20" : WHITE_BUTTON_CLASS}>Put in Cloud Storage</Button>
          </PopoverTrigger>
          <Offer file={file} agent={agent} onConfirm={() => onAnswer(true)} />
        </Popover>
      </DialogFooter>
    </>
  );
}

/** Why storage is worth it, and what it costs. David's pick (2026-12-20): real green checks, and no lime. */
function Offer({ file, agent, onConfirm }: { file: File; agent: TooBigFilesConfig["agent"]; onConfirm: () => void }) {
  // Not on Confirm: a held or doubled Enter would agree to a price nobody read.
  const perks = useRef<HTMLUListElement>(null);
  return (
    <PopoverContent align="end" sideOffset={10} collisionPadding={12} mobileTitle="Put in Cloud Storage" autoFocusRef={perks} className="p-4 md:w-[316px] md:rounded-2xl md:border-foreground/12 md:bg-menu-surface md:shadow-2xl md:dark:bg-muted">
      <ul ref={perks} tabIndex={-1} className="grid gap-3 text-[13px] text-foreground outline-none">
        <Perk icons={<AgentLogos first={agent} />}>Any agent can open it</Perk>
        <Perk icons={<><Icon name="Laptop" className="size-4" aria-hidden /><Icon name="Smartphone" className="size-4" aria-hidden /></>}>Open it from any device</Perk>
        <Perk icons={<Icon name="Cloud" className="size-4" aria-hidden />}>Upload once, use it anytime</Perk>
      </ul>
      <div className="mt-4 flex items-center justify-between gap-4 border-t border-foreground/10 pt-3.5">
        <p className="text-[13px] font-medium leading-tight text-foreground">
          {monthlyPrice(file.size)}
          <span className="mt-1 block text-xs font-normal text-muted-foreground">Delete it anytime</span>
        </p>
        <Button type="button" size="sm" className={cn("shrink-0 rounded-full px-4 text-[13px] max-md:pointer-coarse:h-10", WHITE_BUTTON_CLASS)} onClick={onConfirm}>Confirm</Button>
      </div>
    </PopoverContent>
  );
}

function Perk({ children, icons }: { children: ReactNode; icons: ReactNode }) {
  return (
    <li className="flex items-center gap-2.5">
      <Icon name="Check" className="size-4 shrink-0 text-success [&_path]:[stroke-width:2.25]" aria-hidden />
      <span className="flex-1">{children}</span>
      <span className="flex items-center gap-2 text-foreground/65">{icons}</span>
    </li>
  );
}

function AgentLogos({ first }: { first: TooBigFilesConfig["agent"] }) {
  const { data } = useSystemProviders();
  const agents = [...new Set([first, "claude-code", "codex", "acp-cursor", "acp-antigravity"])].flatMap((id) => data?.find((agent) => agent.id === id) ?? []);
  return agents.slice(0, 4).map((agent) => <ProviderIcon key={agent.id} providerKind="agent" provider={agent} className="size-4" aria-hidden />);
}

/** The draft's files on their way to storage, and the ones that didn't make it. */
export function StoredUploadChips({ draft }: { draft: string }) {
  const uploads = useStoredUploads(draft), running = uploads.filter(({ error }) => error === null), failed = uploads.filter(({ error }) => error !== null);
  return (
    <>
      {running.length > 0 ? (
        <div className="mx-3 mb-1 mt-1 flex flex-wrap gap-1.5">
          {running.map((upload) => (
            <AttachmentChip key={upload.id} name={upload.file.name} size={formatStoredSize(upload.file.size)} removeLabel={`Stop uploading ${upload.file.name}`} onRemove={() => dropStoredUpload(upload)}>
              <span className="flex shrink-0 items-center gap-1 text-foreground/60">
                <Icon name="Cloud" className="size-3.5" aria-hidden />
                <span className="tabular-nums">Cloud Storage {upload.percent}%</span>
              </span>
              <span aria-hidden className="absolute bottom-0 left-0 h-0.5 bg-foreground/70 transition-[width]" style={{ width: `${upload.percent}%` }} />
            </AttachmentChip>
          ))}
        </div>
      ) : null}
      <PromptAttachmentFailures
        failures={failed.map((upload) => {
          const { text, url } = splitBillingLink(upload.error ?? "");
          return { name: upload.file.name, reason: text, action: url ? { label: "Get credits", run: () => void openUrlInExternalBrowser(url) } : { label: "Try again", run: () => retryStoredUpload(upload) } };
        })}
        onDismiss={(index) => { const upload = failed[index]; if (upload) dropStoredUpload(upload); }}
      />
    </>
  );
}
