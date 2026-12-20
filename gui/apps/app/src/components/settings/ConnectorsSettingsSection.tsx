import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ConnectorSummary } from "@cloudroom/sdk/browser";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { sdk } from "@/lib/sdk";
import { openUrlInExternalBrowser } from "@/lib/url-open-routing";
import { Card, errorText } from "./CloudEnvironmentSettingsSection";

const CONNECTORS_KEY = ["cloudroom-connectors"];
const WAIT_MS = 5 * 60_000;

type AuthMode = "auto" | "oauth" | "headers" | "none";
type Transport = "http" | "sse";

export function ConnectorsSettingsSection() {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [transport, setTransport] = useState<Transport>("http");
  const [authKind, setAuthKind] = useState<AuthMode>("auto");
  const [headerKey, setHeaderKey] = useState("Authorization");
  const [headerValue, setHeaderValue] = useState("");
  const [waiting, setWaiting] = useState<{ id: string; until: number } | null>(null);

  const list = useQuery({
    queryKey: CONNECTORS_KEY,
    queryFn: async ({ signal }) => {
      const reply = (await sdk.cloudroom.connectors({ action: "list" }, signal)) as { connectors: ConnectorSummary[] };
      return reply.connectors ?? [];
    },
    refetchInterval: waiting ? 2_000 : false,
    retry: false,
  });

  const connectors = list.data ?? [];
  const waitDone = Boolean(waiting && connectors.some((c) => c.id === waiting.id && c.status === "connected"));

  useEffect(() => {
    if (!waiting) return;
    if (waitDone) return setWaiting(null);
    const left = waiting.until - Date.now();
    if (left <= 0) return setWaiting(null);
    const timer = setTimeout(() => setWaiting(null), left);
    return () => clearTimeout(timer);
  }, [waiting, waitDone]);

  const invalidate = () => void queryClient.invalidateQueries({ queryKey: CONNECTORS_KEY });

  const add = useMutation({
    mutationFn: async () => {
      const headers = authKind === "headers" && headerKey.trim() && headerValue.trim()
        ? { [headerKey.trim()]: headerValue.trim() }
        : undefined;
      return (await sdk.cloudroom.connectors({
        action: "add",
        name: name.trim(),
        url: url.trim(),
        transport,
        authKind,
        ...(headers ? { headers } : {}),
      })) as { connector: ConnectorSummary };
    },
    onSuccess: ({ connector }) => {
      setName("");
      setUrl("");
      setHeaderValue("");
      invalidate();
      if (connector.status === "pending" && connector.authKind === "oauth") {
        startOAuth.mutate(connector.id);
      }
    },
  });

  const startOAuth = useMutation({
    mutationFn: async (id: string) =>
      (await sdk.cloudroom.connectors({ action: "startOAuth", id })) as { authorizeUrl: string; name: string },
    onSuccess: ({ authorizeUrl }, id) => {
      openUrlInExternalBrowser(authorizeUrl);
      if (connectors.find((c) => c.id === id)?.status !== "connected") {
        setWaiting({ id, until: Date.now() + WAIT_MS });
      }
    },
  });

  const refresh = useMutation({
    mutationFn: (id: string) => sdk.cloudroom.connectors({ action: "refresh", id }),
    onSuccess: invalidate,
  });

  const remove = useMutation({
    mutationFn: (id: string) => sdk.cloudroom.connectors({ action: "remove", id }),
    onSuccess: (_, id) => {
      if (waiting?.id === id) setWaiting(null);
      invalidate();
    },
  });

  const problem = errorText(add.error ?? startOAuth.error ?? refresh.error ?? remove.error ?? (list.isError ? list.error : null));
  const canAdd = Boolean(name.trim() && url.trim() && !add.isPending);

  return (
    <div className="space-y-5">
      <div className="space-y-1">
        <h2 className="text-base font-semibold text-foreground">Connectors</h2>
        <p className="text-xs text-subtle-foreground">
          Connect an MCP server once here and every agent in Cloudroom (Local and Cloud, any harness) can use it. OAuth tokens stay encrypted on Cloudroom&apos;s servers and refresh automatically.
        </p>
      </div>

      <Card
        icon="Plus"
        title="Add MCP connector"
        description="Paste a remote HTTPS MCP server URL. Cloudroom detects MCP OAuth automatically or sends your API key header."
      >
        <form
          className="space-y-3 border-t border-border px-4 py-3.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (canAdd) add.mutate();
          }}
        >
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Name (e.g. linear)"
              aria-label="Connector name"
            />
            <Input
              className="sm:col-span-2"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://mcp.linear.app/mcp"
              aria-label="MCP URL"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <label className="flex items-center gap-1.5 text-subtle-foreground">
              <span>Auth</span>
              <select
                value={authKind}
                onChange={(e) => setAuthKind(e.target.value as AuthMode)}
                className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
              >
                <option value="auto">Auto (OAuth or none)</option>
                <option value="oauth">MCP OAuth</option>
                <option value="headers">API key / header</option>
                <option value="none">None</option>
              </select>
            </label>
            <label className="flex items-center gap-1.5 text-subtle-foreground">
              <span>Transport</span>
              <select
                value={transport}
                onChange={(e) => setTransport(e.target.value as Transport)}
                className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
              >
                <option value="http">Streamable HTTP</option>
                <option value="sse">SSE</option>
              </select>
            </label>
            <Button type="submit" size="sm" className="ml-auto" disabled={!canAdd}>
              <Icon name="Plus" className="size-3.5" />
              {add.isPending ? "Adding…" : "Add connector"}
            </Button>
          </div>
          {authKind === "headers" && (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <Input
                value={headerKey}
                onChange={(e) => setHeaderKey(e.target.value)}
                placeholder="Header name (Authorization)"
                aria-label="Header name"
              />
              <Input
                className="sm:col-span-2"
                type="password"
                value={headerValue}
                onChange={(e) => setHeaderValue(e.target.value)}
                placeholder="Bearer sk_..."
                aria-label="Header value"
              />
            </div>
          )}
        </form>
      </Card>

      <Card
        icon="ElectricPlugs"
        title="Connected"
        description="Agents discover tools via connectors_search, connectors_describe, and connectors_call (or room-cli connectors)."
      >
        {list.isLoading ? (
          <p className="border-t border-border px-4 py-3 text-xs text-subtle-foreground">Loading connectors…</p>
        ) : !connectors.length ? (
          <p className="border-t border-border px-4 py-3 text-xs text-subtle-foreground">
            No connectors yet. Add an MCP URL above to get started.
          </p>
        ) : (
          <div className="divide-y divide-border border-t border-border">
            {connectors.map((connector) => {
              const isWaiting = waiting?.id === connector.id || (startOAuth.isPending && startOAuth.variables === connector.id);
              const statusLabel = connector.status === "connected" ? "Connected" : connector.status === "pending" ? "Needs sign-in" : "Error";
              const statusClass = connector.status === "connected"
                ? "text-foreground"
                : connector.status === "error"
                  ? "text-destructive-text"
                  : "text-subtle-foreground";
              return (
                <div key={connector.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-mono text-sm font-medium text-foreground">{connector.name}</span>
                      <span className={`text-xs ${statusClass}`}>{statusLabel}</span>
                      {connector.status === "connected" && (
                        <span className="text-xs text-subtle-foreground">· {connector.toolCount} tools</span>
                      )}
                    </div>
                    <p className="truncate text-xs text-subtle-foreground">
                      {connector.url} · {connector.authKind}
                    </p>
                    {connector.lastError && (
                      <p className="truncate text-xs text-destructive-text" title={connector.lastError}>
                        {connector.lastError}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {connector.authKind === "oauth" && (
                      <Button
                        type="button"
                        size="sm"
                        variant={connector.status === "pending" ? "default" : "outline"}
                        disabled={isWaiting}
                        onClick={() => startOAuth.mutate(connector.id)}
                      >
                        <Icon name={connector.status === "connected" ? "ExternalLink" : "Lock"} className="size-3.5" />
                        {isWaiting ? "Waiting for browser…" : connector.status === "connected" ? "Reconnect" : "Sign in"}
                      </Button>
                    )}
                    {connector.status !== "pending" && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={refresh.isPending && refresh.variables === connector.id}
                        onClick={() => refresh.mutate(connector.id)}
                      >
                        {refresh.isPending && refresh.variables === connector.id ? "Syncing…" : "Refresh"}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-label={`Remove ${connector.name}`}
                      disabled={remove.isPending && remove.variables === connector.id}
                      onClick={() => remove.mutate(connector.id)}
                    >
                      <Icon name="Trash2" className="size-3.5" />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {problem && (
        <p role="alert" className="text-xs text-destructive-text">
          {problem}
        </p>
      )}
    </div>
  );
}
