import { useState, type ComponentType } from "react";
import { useMutation, useMutationState, useQueryClient } from "@tanstack/react-query";
import { versionsOf } from "@cloudroom/domain";
import type { SystemExecutionOptionsQuery } from "@cloudroom/server-contract";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { HERMES_MODEL } from "@/cloud/cloud-api";
import { getProviderIconInfo } from "@/lib/display/provider-icons";
import { sdk } from "@/lib/net/sdk";
import { restartProviderModels } from "./ModelUnavailable";

type Logo = ComponentType<{ className?: string }>;
type Login = { account: string; family: string; apiKey?: string };

const agentLogo = (id: string): Logo => getProviderIconInfo("agent", id, { logoUrl: null, pluginId: id }).icon;
const HermesLogo = agentLogo("acp-hermes-agent");
const CloudLogo: Logo = ({ className }) => <Icon name="Cloud" className={className} aria-hidden />;
const OpenRouterLogo: Logo = ({ className }) => (
  <svg viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden className={className}>
    <path d="M18.654 3.87a5.087 5.087 0 110 10.174L23.7 19.09c.64.641.187 1.737-.72 1.737H8.48a8.479 8.479 0 010-16.958h10.175zM8.479 7.26a5.087 5.087 0 100 10.176 5.087 5.087 0 000-10.175z" />
  </svg>
);

const LOGOS: Record<string, Logo> = {
  "custom:cloudroom": CloudLogo,
  "openai-codex": agentLogo("codex"),
  "openai-api": agentLogo("codex"),
  openrouter: OpenRouterLogo,
  anthropic: agentLogo("claude-code"),
};

/** The account a model runs on, as a logo. */
export const hermesLogo = (model: string): Logo => LOGOS[HERMES_MODEL.exec(model)?.[1] ?? ""] ?? HermesLogo;

/** Accounts Hermes signs in to in the browser, with two models each. A family, not a version: a click gets its newest. */
const ACCOUNTS = [
  { id: "openai-codex", name: "ChatGPT", models: [["GPT Astra", "astra"], ["GPT Sol", "sol"]] },
  { id: "openrouter", name: "OpenRouter", models: [["Claude Opus", "opus"], ["Gemini Neon", "neon"]] },
  { id: "nous", name: "Nous Portal", models: [["GLM", "glm-*"], ["Kimi Flash", "kimi-k*-flash"]] },
] as const;

/** A pasted key's prefix names its provider: Hermes's id for it, the variable Hermes reads in Cloud, and the family to start on. */
export const HERMES_KEYS = [
  ["sk-or-", "openrouter", "OPENROUTER_API_KEY", "opus"],
  ["sk-ant-", "anthropic", "ANTHROPIC_API_KEY", "opus"],
  ["sk-", "openai-api", "OPENAI_API_KEY", "astra"],
] as const;

const ROW = "group/login flex h-(--model-row-height) w-full shrink-0 items-center gap-2 rounded-lg px-2 text-left hover:bg-state-hover hover:text-foreground";

/** Below Hermes's own list: models of the accounts it isn't signed in to. Picking one signs in, then selects it. */
export function HermesAccounts({ listed, routing, onPick }: {
  listed: readonly string[];
  routing: SystemExecutionOptionsQuery | undefined;
  onPick: (model: string) => void;
}) {
  const queryClient = useQueryClient();
  const [key, setKey] = useState<string | null>(null);
  const known = HERMES_KEYS.find(([prefix]) => key?.trim().startsWith(prefix));
  const login = useMutation({
    mutationKey: ["hermes-login"],
    meta: { showErrorToast: false },
    mutationFn: async ({ account, family, apiKey }: Login) => {
      await sdk.cloudroom.hermesSignIn(account, apiKey);
      // So a Cloud thread started right after has the login too.
      void sdk.cloudroom.copyLoginsNow().catch(() => {});
      const { models } = await restartProviderModels(queryClient, "acp-hermes-agent", routing);
      const own = models.flatMap(({ model }) => (model.startsWith(`${account}:`) ? [{ id: model.slice(account.length + 1), model }] : []));
      // An account without that family, like a ChatGPT plan without Astra, gets the first model it lists.
      const pick = versionsOf(family, own)[0] ?? own[0];
      if (!pick) throw new Error("Signed in, but Hermes doesn't list its models yet. Try again in a minute.");
      return pick.model;
    },
    onSuccess: (model) => {
      setKey(null);
      onPick(model);
    },
  });
  // Read from the cache, so a reopened picker still shows the sign-in that waits in the browser, or why it failed.
  const last = useMutationState({ filters: { mutationKey: ["hermes-login"] }, select: (mutation) => mutation.state }).at(-1);
  const waiting = last?.status === "pending" ? (last.variables as Login) : undefined;
  return (
    <div className="flex min-h-0 flex-col overflow-y-auto border-t border-foreground/[0.07] px-1.5 py-1 text-xs text-muted-foreground peer-empty/models:border-t-0">
      {ACCOUNTS.filter(({ id }) => !listed.some((model) => model.startsWith(`${id}:`))).flatMap(({ id, name, models }) => {
        const Logo = hermesLogo(`${id}:`);
        return models.map(([label, family]) => (
          <button key={label} type="button" className={ROW} onClick={() => login.mutate({ account: id, family })}>
            <Logo className="size-3.5 shrink-0" />
            <span className="flex-1 truncate">{label}</span>
            {waiting?.account === id && waiting.family === family && !waiting.apiKey ? (
              <span role="status" className="flex items-center gap-1.5">
                Finish in your browser
                <Icon name="Spinner" className="size-3.5 animate-spin" aria-hidden />
              </span>
            ) : (
              <>
                <span className="text-subtle-foreground group-hover/login:hidden">{name}</span>
                <span className="hidden items-center gap-1 font-medium text-primary-text group-hover/login:flex">
                  Sign in with {name}
                  <Icon name="ArrowRight" className="size-3.5" aria-hidden />
                </span>
              </>
            )}
          </button>
        ));
      })}
      {key === null ? (
        <button type="button" className={ROW} onClick={() => setKey("")}>
          <Icon name="SquareLock02" className="size-3.5 shrink-0" aria-hidden />
          {waiting?.apiKey ? "Connecting…" : "Use an API key…"}
        </button>
      ) : (
        <form
          className="flex shrink-0 items-center gap-1.5 p-1"
          onSubmit={(event) => {
            event.preventDefault();
            if (known) login.mutate({ account: known[1], family: known[3], apiKey: key.trim() });
          }}
        >
          <input
            autoFocus
            type="password"
            autoComplete="off"
            aria-label="API key"
            placeholder="OpenRouter, Anthropic, or OpenAI key"
            value={key}
            onChange={(event) => setKey(event.target.value)}
            className="h-7 min-w-0 flex-1 rounded-md border bg-background px-2 text-foreground"
          />
          <Button type="submit" size="sm" className="h-7" disabled={!known || Boolean(waiting?.apiKey)}>
            {waiting?.apiKey ? "Connecting…" : "Connect"}
          </Button>
        </form>
      )}
      {last?.error ? (
        <p role="alert" className="px-2 py-1 text-destructive-text">{last.error.message.replace(/^HTTP \d+: /, "")}</p>
      ) : null}
    </div>
  );
}
