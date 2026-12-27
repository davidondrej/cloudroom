import { useEffect, useState } from "react";
import { SettingsSignInCode, manualSignInUrl } from "@/components/SignInCode";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@cloudroom/shared-ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@cloudroom/shared-ui/dropdown-menu";
import { Icon } from "@cloudroom/shared-ui/icon";
import { COMPUTER } from "@cloudroom/domain";
import { SettingsRow, SettingsRowList, SettingsSection } from "@/components/ui/settings-section";
import { sdk } from "@/lib/net/sdk";
import { isPhoneRelay, signOutPhone } from "@/cloud/cloud-mode";
import { viewingOtherMac } from "@/cloud/mac-connection";
import { useClipboardCopy } from "@/lib/composer/clipboard";
import { useCloudroomAccount, useSignInLinkOpener } from "@/hooks/queries/cloudroom-queries";
import { MacAccessMenuItems, useMacAccessLevel, MAC_ACCESS_TITLE } from "@/components/sidebar/MacAccessChip";
import { FixPrompt } from "@/components/ui/fix-prompt";
import { ConfirmDialog, ConfirmDialogContent } from "@cloudroom/shared-ui/confirm-dialog";
import { cloudUnavailableFixPrompt, plainError, syncFixPrompt } from "@/lib/fix-prompts";
import { AccountOverview, StatusPill } from "./AccountOverview";
import { SelfHostedCoreForm } from "./SelfHostedCoreForm";
import { WrappedCover } from "@/components/Wrapped";

function useRefreshCloudroom() {
  const queryClient = useQueryClient();
  return async () => {
    await Promise.all([queryClient.invalidateQueries({ queryKey: ["cloudroom-account"] }), queryClient.invalidateQueries({ queryKey: ["cloudroom-connection"] })]);
  };
}

export function CloudroomAccountSettings() {
  const queryClient = useQueryClient();
  const [signInUrl, setSignInUrl] = useState<string | null>(null);
  const browser = useSignInLinkOpener();
  const [signOutOpen, setSignOutOpen] = useState(false);
  const status = useCloudroomAccount();
  const activeSignInUrl = signInUrl ?? status.data?.signInUrl ?? null;
  const unopenedUrl = browser.unopened !== null && activeSignInUrl !== null
    && (browser.unopened === activeSignInUrl || browser.unopened === manualSignInUrl(activeSignInUrl))
    ? browser.unopened
    : null;
  const copyLink = useClipboardCopy({ text: unopenedUrl ?? activeSignInUrl ?? "" });
  const refresh = useRefreshCloudroom();
  const action = useMutation({
    mutationFn: async (kind: "sign-in" | "cancel") => {
      if (kind === "sign-in") {
        const { url } = await sdk.cloudroom.signIn();
        setSignInUrl(url);
        browser.open(url);
      } else {
        await sdk.cloudroom[kind]();
        setSignInUrl(null);
      }
    },
    onSuccess: refresh,
  });
  const check = useMutation({
    mutationFn: async () => {
      await sdk.cloudroom.checkPreviews();
      for (let second = 0; second < 12; second++) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if ((await sdk.cloudroom.status()).previews?.state === "connected") return await refresh();
      }
    },
    onSettled: refresh,
  });
  const account = status.data?.account;
  const ready = status.data?.ready;
  useEffect(() => { void queryClient.invalidateQueries({ queryKey: ["cloudroom-connection"] }); }, [queryClient, account?.id, ready]);
  const error = action.error instanceof Error ? action.error.message : status.data?.signInError;
  const sync = status.data?.sync;
  const syncBroken = ready && sync && (sync.issue || sync.state === "offline" || sync.state === "conflict");
  const previews = status.data?.previews;
  // A helper that couldn't start says why first (#109), then why a running one can't connect.
  const previewProblem = previews && previews.state !== "connected" ? previews.issue ?? (previews.explained ? previews.message : null) : null;
  const resetCheck = check.reset;
  useEffect(() => { if (previews?.state === "connected") resetCheck(); }, [previews?.state, resetCheck]);
  const signedIn = account && !status.data?.signingIn;
  return <>
    {signedIn ? <section className="space-y-4">
      <h2 className="sr-only">Cloudroom account</h2>
      <div className="space-y-3 empty:hidden">
        {sync && (sync.issue || sync.conflicts) ? <p role="status" className="text-sm">{sync.issue ?? `${sync.conflicts} conflicting files need review.`}</p> : null}
        {previewProblem ? <div role="status" className="rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-center text-sm">
          <p className="flex items-center justify-center gap-1.5 font-medium text-foreground"><Icon name="AlertTriangle" className="size-4 shrink-0 text-warning-text" aria-hidden />{MAC_ACCESS_TITLE} and previews can't connect</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {previewProblem}{" "}
            {check.isPending ? "Checking…" : <>{check.isSuccess && "Still can't connect. "}<Button variant="link" className="h-auto p-0 align-baseline text-xs font-normal text-muted-foreground underline underline-offset-2 hover:text-foreground" onClick={() => check.mutate()}>Check now</Button></>}
          </p>
        </div> : null}
        {error && <p role="alert" className="text-sm">{error}</p>}
      </div>
      <AccountOverview email={account.email} onSignOut={() => setSignOutOpen(true)} />
      <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 pt-1">
        <StatusPill ok={Boolean(ready)} title={ready ? undefined : status.data?.error ?? undefined}>{ready ? "Cloud connected" : status.data?.error ? plainError(status.data.error) : "Cloud is unavailable. Your VM may still be working."}</StatusPill>
        {previews && <StatusPill ok={previews.state === "connected"} title={previews.issue ?? previews.message ?? undefined}>{previews.state === "connected" ? "Previews ready" : "Previews reconnecting"}</StatusPill>}
        {sync && <StatusPill ok={sync.state === "synced"} title="Skills and portable agent settings sync automatically.">{sync.state === "synced" ? "Synced" : `Sync: ${sync.state}`}</StatusPill>}
        {!ready ? <FixPrompt prompt={cloudUnavailableFixPrompt(status.data?.error)} /> : sync && syncBroken && <FixPrompt prompt={syncFixPrompt(sync.state, sync.issue)} />}
      </div>
      <WrappedCover />
      <SignOutDialog open={signOutOpen} onOpenChange={setSignOutOpen} />
    </section> : <SettingsSection title="Cloudroom account" description="Sign in to connect your existing cloud VM. Local execution stays available.">
      <div className="space-y-3 text-sm">
        <p>{account ? account.email : "Not signed in to Cloudroom"}</p>
        {status.isError && <p role="alert">Could not reach the local Cloudroom backend.</p>}
        {error && <p role="alert">{error}</p>}
        {status.data?.signingIn ? <>
          <p role="status">Finish signing in and confirm your account in the browser.</p>
          {unopenedUrl && <p role="alert" className="break-all">Your browser didn't open. Copy this link into any browser:<span className="mt-1 block text-muted-foreground select-all">{unopenedUrl}</span></p>}
          <div className="flex gap-2">{activeSignInUrl && <Button variant="outline" onClick={() => browser.open(activeSignInUrl)}>Open browser again</Button>}{unopenedUrl && <Button variant="outline" onClick={() => void copyLink.copy()}>{copyLink.copied ? "Copied" : "Copy link"}</Button>}<Button variant="outline" disabled={action.isPending} onClick={() => action.mutate("cancel")}>Cancel sign-in</Button></div>
          <SettingsSignInCode
            key={activeSignInUrl ?? "pending"}
            url={activeSignInUrl}
            openCodePage={(target) => { const manual = manualSignInUrl(target); if (manual) browser.open(manual); }}
          />
        </> : !status.data?.selfHosted && <div className="flex gap-2"><Button disabled={action.isPending || status.isPending || status.isError} onClick={() => action.mutate("sign-in")}>Sign in to Cloudroom</Button></div>}
        {status.data && !account && !status.data.signingIn && <SelfHostedCoreForm connected={status.data.selfHosted === true} ready={status.data.ready} error={status.data.error} />}
      </div>
    </SettingsSection>}
  </>;
}

export function MacAccessControl({ label = true }: { label?: boolean }) {
  const status = useCloudroomAccount();
  const { current, select, saving } = useMacAccessLevel();
  if (!status.data?.account || status.data.signingIn || status.data.macAccessSupported === false) return null;
  return <div className="flex max-w-full shrink-0 flex-wrap items-center gap-x-2 gap-y-1">
    {label && <span className="text-xs text-subtle-foreground/75">{MAC_ACCESS_TITLE}</span>}
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" aria-label={`${MAC_ACCESS_TITLE}: ${current.label}`} disabled={saving}>{current.label}<Icon name="ChevronDown" className="text-muted-foreground" aria-hidden /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" mobileTitle={MAC_ACCESS_TITLE} className="w-72 p-1.5"><MacAccessMenuItems current={current} select={select} /></DropdownMenuContent>
    </DropdownMenu>
  </div>;
}

/** This computer's machine page: the same control as its row in Machines, and why the helper can't start (#109). */
export function MacAccessSection() {
  const status = useCloudroomAccount();
  const { current } = useMacAccessLevel();
  if (!status.data?.account || status.data.signingIn || status.data.macAccessSupported === false) return null;
  const issue = status.data.previews?.state !== "connected" ? status.data.previews?.issue : null;
  return <SettingsSection title={MAC_ACCESS_TITLE} description={`What Cloud agents may do on this ${COMPUTER}.`}>
    <SettingsRowList>
      <SettingsRow>
        <span className="min-w-0 flex-1 text-sm text-muted-foreground">{current.description}</span>
        <MacAccessControl label={false} />
      </SettingsRow>
    </SettingsRowList>
    {issue ? <p role="status" className="mt-2 text-xs text-warning-text">{issue}</p> : null}
  </SettingsSection>;
}

// The confirm step keeps sign-out from being a single stray click.
export function SignOutDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const refresh = useRefreshCloudroom();
  // A phone signs only itself out at the relay, with its Mac on or off: the Mac's logout would sign the Mac out.
  const logout = useMutation({ mutationFn: () => isPhoneRelay() && !viewingOtherMac() ? signOutPhone() : sdk.cloudroom.logout(), onSuccess: async () => { onOpenChange(false); window.dispatchEvent(new Event("cloudroom:signed-out")); await refresh(); } });
  const resetLogout = logout.reset;
  useEffect(() => { if (open) resetLogout(); }, [open, resetLogout]);
  return <ConfirmDialog open={open} onOpenChange={onOpenChange}>
    <ConfirmDialogContent
      title="Sign out of this app?"
      description="Cloud agents keep running and local history stays. To switch accounts, sign out first. Existing cloud threads stay on their original account and VM."
      error={logout.error instanceof Error ? logout.error.message : null}
      confirmLabel="Sign out"
      pending={logout.isPending}
      onConfirm={() => logout.mutate()}
    />
  </ConfirmDialog>;
}
