import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { sdk } from "@/lib/net/sdk";

/** Wait 5 seconds before showing the quiet backup link so fast browser sign-ins stay uncluttered. */
export const SIGN_IN_CODE_DELAY_MS = 5_000;
export const SIGN_IN_CODE_LENGTH = 8;

export const cleanSignInCode = (text: string) =>
  text.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, SIGN_IN_CODE_LENGTH);

export const formatSignInCode = (code: string) =>
  code.length > 4 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;

export function manualSignInUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    parsed.searchParams.set("manual", "1");
    return parsed.toString();
  } catch {
    return null;
  }
}

/** False for the first 5 seconds of a pending sign-in so a normal browser return never shows backup UI. */
export function useLateSignIn(active: boolean, resetKey?: string | null): boolean {
  const currentKey = active ? (resetKey ?? "") : null;
  const [lateKey, setLateKey] = useState<string | null>(null);
  useEffect(() => {
    if (currentKey === null) return;
    const timer = setTimeout(() => setLateKey(currentKey), SIGN_IN_CODE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [currentKey]);
  return currentKey !== null && lateKey === currentKey;
}

/** Auto-submitting 8-character sign-in code state shared across Onboarding and Settings. */
export function useSignInCode() {
  const client = useQueryClient();
  const [code, setCode] = useState("");
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const generationRef = useRef(0);
  const checkingRef = useRef(false);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const submit = useCallback(async (value: string) => {
    if (checkingRef.current) return;
    clearTimer();
    const generation = ++generationRef.current;
    checkingRef.current = true;
    setChecking(true);
    setError("");
    try {
      await sdk.cloudroom.submitSignInCode(value);
      await Promise.all([
        client.invalidateQueries({ queryKey: ["cloudroom-account"] }),
        client.invalidateQueries({ queryKey: ["cloudroom-connection"] }),
      ]);
      if (generationRef.current === generation) setCode("");
    } catch (cause) {
      await client.invalidateQueries({ queryKey: ["cloudroom-account"] });
      if (generationRef.current === generation) {
        setError(cause instanceof Error ? cause.message : "Could not finish sign-in. Try again.");
      }
    } finally {
      if (generationRef.current === generation) {
        checkingRef.current = false;
        setChecking(false);
      }
    }
  }, [clearTimer, client]);

  const change = useCallback((text: string) => {
    clearTimer();
    setError("");
    const next = cleanSignInCode(text);
    setCode(next);
    if (next.length === SIGN_IN_CODE_LENGTH && !checkingRef.current) {
      // Brief pause so the formatted code lands visually before switching to "Signing you in…".
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        void submit(next);
      }, 250);
    }
  }, [clearTimer, submit]);

  const paste = useCallback((text: string) => {
    change(text);
  }, [change]);

  const submitNow = useCallback(() => {
    if (code.length === SIGN_IN_CODE_LENGTH) void submit(code);
  }, [code, submit]);

  const reset = useCallback(() => {
    clearTimer();
    generationRef.current++;
    checkingRef.current = false;
    setCode("");
    setChecking(false);
    setError("");
  }, [clearTimer]);

  useEffect(() => () => {
    clearTimer();
    generationRef.current++;
  }, [clearTimer]);

  return { code, checking, error, change, paste, submitNow, reset };
}

/** Quiet 5-second delayed sign-in code recovery for Settings and inline sign-in prompts. */
export function SettingsSignInCode({
  url,
  openCodePage,
  className,
}: {
  url: string | null;
  openCodePage: (url: string | null) => void;
  className?: string;
}) {
  const late = useLateSignIn(true, url);
  const [open, setOpen] = useState(false);
  const codeInput = useSignInCode();

  if (!open) {
    if (!late) return null;
    return (
      <p className={cn("text-[13px] text-muted-foreground duration-1000 ease-out animate-in fade-in-0 fill-mode-both", className)}>
        Not working?{" "}
        <button
          type="button"
          className="underline underline-offset-[3px] hover:text-foreground"
          onClick={() => { setOpen(true); openCodePage(url); }}
        >
          Use a sign-in code
        </button>
      </p>
    );
  }

  return (
    <div className={cn("space-y-2 duration-300 animate-in fade-in-0", className)}>
      <Input
        autoFocus
        aria-label="Sign-in code"
        placeholder="Paste your sign-in code"
        value={formatSignInCode(codeInput.code)}
        disabled={codeInput.checking}
        onChange={(event) => codeInput.change(event.target.value)}
        onPaste={(event) => { event.preventDefault(); codeInput.paste(event.clipboardData.getData("text")); }}
        onKeyDown={(event) => { if (event.key === "Enter" && codeInput.code.length === SIGN_IN_CODE_LENGTH) codeInput.submitNow(); }}
        autoComplete="off"
        spellCheck={false}
        className={cn("max-w-[320px]", codeInput.code && "font-mono tracking-[0.08em]")}
      />
      {codeInput.checking ? (
        <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
          <Icon name="Loading" className="size-3.5 animate-spin" aria-hidden />
          Signing you in…
        </p>
      ) : codeInput.error ? (
        <p role="alert" className="text-xs text-destructive">
          {codeInput.error}
          {url && <>{" "}<button type="button" className="underline underline-offset-[3px]" onClick={() => openCodePage(url)}>Get a new code</button></>}
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">
          Copy it from your browser.
          {url && <>{" "}<button type="button" className="underline underline-offset-[3px] hover:text-foreground" onClick={() => openCodePage(url)}>Reopen</button></>}
        </p>
      )}
    </div>
  );
}
