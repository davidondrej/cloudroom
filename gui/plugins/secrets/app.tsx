import { useEffect, useMemo, useRef, useState } from "react";
import {
  definePluginApp,
  type PluginPendingInteractionProps,
} from "@cloudroom/plugin-sdk/app";
import { Button } from "@cloudroom/shared-ui/button";
import { POINTER_COARSE_QUERY } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import { Label } from "@cloudroom/shared-ui/label";
import {
  DashedLineCircleIcon,
  SquareLock02Icon,
  ViewIcon,
  ViewOffSlashIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@cloudroom/shared-ui/hugeicons-icon";
import {
  SECRET_REQUEST_RENDERER_ID,
  secretRequestPayloadSchema,
  secretRequestResponseSchema,
} from "@cloudroom/plugin-interaction-contracts";
import { reconcileDotenv } from "./src/dotenv.js";

// Pasted keys often carry spaces or zero-width characters at the edges.
// Strip only those; never change anything inside the value.
const EDGE_JUNK = /^[\s\u200B-\u200D\u2060\uFEFF]+|[\s\u200B-\u200D\u2060\uFEFF]+$/gu;

/**
 * A chat's message box holds the cursor by default, so a quick paste would land in the chat. Keeps the cursor in the
 * form's first field until the user's first click or key, unless they are typing a message, and gives it back at the end.
 */
function useCursorFromMessageBox() {
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    // On a touch screen, focus would open the keyboard.
    if (window.matchMedia(POINTER_COARSE_QUERY).matches) return;
    let messageBox: HTMLElement | null = null;
    const takeCursor = () => {
      const form = formRef.current;
      const active = document.activeElement;
      if (!form || !(active instanceof HTMLElement) || form.contains(active))
        return;
      if (active !== document.body) {
        const chat = active.closest("[data-scroll-footer]")?.parentElement;
        const isTyping = active.textContent?.trim() !== "";
        if (!chat?.contains(form) || isTyping) return;
        messageBox = active;
      }
      form.querySelector("input")?.focus();
    };
    // Opening a thread focuses its message box too, often after this form shows.
    const settled = new AbortController();
    const { signal } = settled;
    const settle = () => settled.abort();
    document.addEventListener("focusin", takeCursor, { signal });
    window.addEventListener("pointerdown", settle, { capture: true, signal });
    window.addEventListener("keydown", settle, { capture: true, signal });
    takeCursor();
    return () => {
      settle();
      if (document.activeElement === document.body) messageBox?.focus();
    };
  }, []);
  return formRef;
}

function SecretRequestInteraction({
  interaction,
  submit,
  cancel,
}: PluginPendingInteractionProps) {
  const parsed = useMemo(
    () => secretRequestPayloadSchema.safeParse(interaction.payload),
    [interaction.payload],
  );
  const [values, setValues] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const formRef = useCursorFromMessageBox();

  if (!parsed.success) {
    return (
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">
          This secret request is invalid.
        </p>
        <Button
          variant="outline"
          onClick={() => void cancel().catch(() => undefined)}
        >
          Cancel
        </Button>
      </div>
    );
  }
  const payload = parsed.data;
  const submitValues = async () => {
    const trimmed = Object.fromEntries(
      Object.entries(values).map(([name, value]) => [
        name,
        value.replace(EDGE_JUNK, ""),
      ]),
    );
    const validated = secretRequestResponseSchema.safeParse({
      values: trimmed,
    });
    if (!validated.success) {
      setFormError(
        "Every secret must be a non-empty single-line value no larger than 16 KiB.",
      );
      return;
    }
    try {
      reconcileDotenv("", validated.data.values);
    } catch {
      setFormError(
        "One value cannot be represented safely in a dotenv assignment.",
      );
      return;
    }
    setFormError(null);
    setBusy(true);
    try {
      try {
        await submit({ values: validated.data.values });
        setValues({});
      } catch {}
    } finally {
      setBusy(false);
    }
  };
  const cancelRequest = async () => {
    try {
      await cancel();
    } catch {}
  };

  return (
    <form
      ref={formRef}
      // Contained: the app's slot is a fieldset, which would otherwise widen to fit the row on a phone.
      className="relative isolate my-3 px-2 py-5 [contain:inline-size]"
      onSubmit={(event) => {
        event.preventDefault();
        void submitValues();
      }}
    >
      {/* Runs from edge to edge of the chat, so it reads as a private zone and not as a message. */}
      <div
        aria-hidden="true"
        className="absolute inset-y-0 left-1/2 -z-10 w-[100cqw] -translate-x-1/2 border-y border-border bg-[color:light-dark(var(--composer),black)]"
      />
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <HugeiconsIcon
          icon={SquareLock02Icon}
          className="size-[18px] shrink-0 text-foreground"
          aria-hidden="true"
        />
        <p className="text-base font-semibold text-foreground">Secure input</p>
        {/* Not "can't see": an agent can still open the file it is saved to. */}
        <p className="ml-auto text-[13px] text-muted-foreground">
          Never sent to the agent.
        </p>
      </div>
      <div className="mt-4 space-y-2">
        {payload.fields.map((field, index) => {
          const inputId = `secret-${interaction.id}-${field.name}`;
          const isRevealed = revealed[field.name] ?? false;
          return (
            <div
              key={field.name}
              className="flex flex-wrap items-center gap-x-4 gap-y-1"
            >
              <Label
                htmlFor={inputId}
                title={[
                  payload.purpose,
                  field.description,
                  `Saves to ${payload.destination.path}`,
                ]
                  .filter(Boolean)
                  .join("\n")}
                className="min-w-0 break-all font-mono text-[13px] font-normal leading-normal text-foreground"
                translate="no"
              >
                {field.name}
              </Label>
              {/* Too narrow for one line, like a phone: the name moves above the field. */}
              <div className="flex min-w-64 flex-1 items-center gap-1">
                <input
                  id={inputId}
                  name={field.name}
                  type={isRevealed ? "text" : "password"}
                  placeholder="Paste here"
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  required
                  value={values[field.name] ?? ""}
                  onChange={(event) =>
                    setValues((current) => ({
                      ...current,
                      [field.name]: event.target.value,
                    }))
                  }
                  className="h-9 min-w-0 flex-1 bg-transparent font-mono text-sm text-foreground outline-none placeholder:font-sans placeholder:text-subtle-foreground disabled:opacity-50 pointer-coarse:text-base"
                />
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-8 shrink-0 text-muted-foreground"
                  aria-label={`${isRevealed ? "Hide" : "Show"} ${field.name}`}
                  aria-pressed={isRevealed}
                  onClick={() =>
                    setRevealed((current) => ({
                      ...current,
                      [field.name]: !current[field.name],
                    }))
                  }
                >
                  <HugeiconsIcon
                    icon={isRevealed ? ViewOffSlashIcon : ViewIcon}
                    className="size-4"
                    aria-hidden="true"
                  />
                </Button>
                {index === payload.fields.length - 1 ? (
                  <>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="font-normal text-muted-foreground"
                      onClick={() => void cancelRequest()}
                    >
                      Cancel
                    </Button>
                    <Button type="submit" size="sm">
                      {busy ? (
                        <HugeiconsIcon
                          icon={DashedLineCircleIcon}
                          className="size-3 animate-spin"
                          aria-hidden="true"
                        />
                      ) : null}
                      Save
                    </Button>
                  </>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
      {formError ? (
        <p role="alert" className="mt-2 text-[13px] text-destructive-text">
          {formError}
        </p>
      ) : null}
    </form>
  );
}

export default definePluginApp((app) => {
  app.slots.pendingInteraction({
    id: SECRET_REQUEST_RENDERER_ID,
    component: SecretRequestInteraction,
  });
});
