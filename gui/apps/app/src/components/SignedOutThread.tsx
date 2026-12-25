import { useNavigate } from "react-router";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { SettingsSignInCode } from "@/components/SignInCode";
import { useCloudroomAccount, useCloudroomSignIn } from "@/hooks/queries/cloudroom-queries";
import { getProjectComposeRoutePath } from "@cloudroom/client-core";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";

/** Replaces a Cloud thread's chat while this computer is signed out (docs/scopes/sandboxes.md). Signing in brings the chat back. */
export default function SignedOutThread({ endedBy, projectId }: { endedBy: "website" | "user"; projectId: string }) {
  const navigate = useNavigate();
  const signIn = useCloudroomSignIn();
  const { signingIn, signInUrl, signInError } = useCloudroomAccount().data ?? {};
  const activeUrl = signIn.data ?? signInUrl ?? null;
  const problem = signIn.unopened ? `Your browser didn't open. Paste this link into any browser: ${signIn.unopened}` : signingIn ? null : signInError;
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-8 pb-[7vh] text-center">
      <span className="flex size-[76px] items-center justify-center rounded-full bg-composer shadow-message ring-1 ring-foreground/10 ring-inset">
        <Icon name="Lock" className="size-8" aria-hidden />
      </span>
      <h1 className="mt-8 text-[40px] leading-tight font-semibold tracking-[-0.03em]">{endedBy === "website" ? "You were signed out" : "You're signed out"}</h1>
      {endedBy === "website" && <p className="mt-3 text-[16px] leading-relaxed text-muted-foreground">This happens when your password changes.</p>}
      <div className="mt-9 flex items-center gap-2">
        {/* Stays clickable while signing in: a second click opens the same link again. */}
        <Button
          className="h-11 border-transparent bg-black px-7 text-[15px] font-semibold text-white hover:bg-black/85 dark:bg-white dark:text-black dark:hover:bg-white/90"
          disabled={signIn.isPending}
          onClick={() => signingIn && activeUrl ? void openUrlInExternalBrowser(activeUrl) : signIn.mutate("signIn")}
        >
          {signingIn ? "Finish in your browser…" : "Sign in"}
        </Button>
        <Button variant="ghost" className="-mr-4 h-11 px-4 text-[15px] text-muted-foreground" onClick={() => navigate(getProjectComposeRoutePath(projectId))}>
          New Local thread
        </Button>
      </div>
      {signingIn && <SettingsSignInCode key={activeUrl ?? "pending"} url={activeUrl} openCodePage={signIn.openCodePage} className="mt-5 flex w-full max-w-[360px] flex-col items-center" />}
      {problem && <p role="alert" className="mt-6 max-w-[430px] text-sm break-words text-muted-foreground select-text">{problem}</p>}
    </div>
  );
}
