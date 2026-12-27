import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Icon } from "@cloudroom/shared-ui/icon";
import { sdk } from "@/lib/net/sdk";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";

/** This Mac's MCP servers, with which cloud ones still need a sign-in. Shared with Settings → Cloud environment. */
const MAC_MCP_KEY = ["cloudroom-mac-mcp"];
const WAIT_MS = 5 * 60_000;

/** One-time cloud sign-ins to MCP servers: opens the server's sign-in page, then checks every 2 s until the cloud has it. */
export function useMcpSignIn(envId: string | null, surface: "settings" | "thread") {
  const settings = surface === "settings";
  const client = useQueryClient();
  const [waiting, setWaiting] = useState<{ name: string; until: number } | null>(null);
  const start = useMutation({
    mutationFn: (name: string) => sdk.cloudroom.startMcpSignIn(name),
    onSuccess: ({ url }, name) => {
      openUrlInExternalBrowser(url);
      setWaiting({ name, until: Date.now() + WAIT_MS });
    },
  });
  const servers = useQuery({
    queryKey: [...MAC_MCP_KEY, envId],
    queryFn: ({ signal }) => sdk.cloudroom.macMcpServers(signal, envId),
    staleTime: settings ? 0 : 60_000,
    refetchInterval: waiting ? 2_000 : settings ? 15_000 : false,
    retry: false,
  });
  const signedIn = servers.data?.servers.some((server) => server.name === waiting?.name && server.signIn === "done");
  useEffect(() => {
    if (!waiting) return;
    if (signedIn) {
      setWaiting(null);
      // One Cloud sign-in can satisfy matching servers in other environments.
      void client.invalidateQueries({ queryKey: MAC_MCP_KEY });
      return;
    }
    const timer = setTimeout(() => setWaiting(null), waiting.until - Date.now());
    return () => clearTimeout(timer);
  }, [client, waiting, signedIn]);
  return {
    servers,
    start: (name: string) => start.mutate(name),
    /** The server whose sign-in is open in the browser. Clicking again starts it over. */
    waitingFor: start.isPending ? start.variables : waiting?.name ?? null,
    /** Why the last Sign in failed, without the SDK's "HTTP 400:" prefix (#2867). */
    error: start.error ? start.error.message.replace(/^HTTP \d+: /, "") || start.error.message : null,
  };
}

/** Cloud threads: one quiet line while a cloud MCP server still needs its one-time sign-in. */
export function CloudMcpSignInNotice({ envId }: { envId: string | null }) {
  const signIn = useMcpSignIn(envId, "thread");
  const needed = (signIn.servers.data?.servers ?? []).filter((server) => server.signIn === "needed").map((server) => server.name);
  if (!needed.length) return null;
  const names = needed.length === 1 ? needed[0] : `${needed.slice(0, -1).join(", ")} and ${needed.at(-1)}`;
  const next = needed[0];
  return (
    <div className="flex w-full max-w-full items-center gap-1.5 px-2 text-xs text-subtle-foreground" aria-label="MCP sign-in">
      <Icon name="Lock" className="size-3 shrink-0" aria-hidden />
      <span className="min-w-0 truncate">
        <span className="font-mono">{names}</span> {needed.length === 1 ? "isn't" : "aren't"} signed in for the cloud ·
      </span>
      <button
        type="button"
        className="shrink-0 cursor-pointer text-foreground underline underline-offset-2 hover:text-foreground/80 disabled:cursor-wait"
        disabled={signIn.waitingFor === next}
        onClick={() => signIn.start(next)}
      >
        {signIn.waitingFor === next ? "Waiting for your browser…" : needed.length === 1 ? "Sign in" : `Sign in to ${next}`}
      </button>
      {signIn.error && (
        <span
          role="alert"
          title={signIn.error}
          className="min-w-0 truncate text-destructive-text"
        >
          {signIn.error}
        </span>
      )}
    </div>
  );
}
