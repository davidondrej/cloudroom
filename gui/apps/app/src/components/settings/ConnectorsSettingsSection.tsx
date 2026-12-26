import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ConnectorCatalogItem, ConnectorSummary } from "@cloudroom/sdk/browser";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { useClipboardCopy } from "@/lib/composer/clipboard";
import { sdk } from "@/lib/net/sdk";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";
import { Card, errorText } from "./CloudEnvironmentSettingsSection";

const CONNECTORS_KEY = ["cloudroom-connectors"];
const WAIT_MS = 5 * 60_000;

// Our own MCP server (web/lib/mcp.ts), for any app or agent that takes one.
const MCP_ADDRESS = "https://www.cloudroom.dev/mcp";
const MCP_GUIDE = "https://www.cloudroom.dev/docs/mcp";

type AuthMode = "auto" | "oauth" | "headers" | "none";
type Transport = "http" | "sse";

/** The other way round: other apps and agents use Cloudroom. */
function UseFromAnywhereCard() {
  const { copied, copy } = useClipboardCopy({ text: MCP_ADDRESS });
  return (
    <Card
      icon="Plug02"
      title="Use Cloudroom from any AI agent"
      description="Grok Bot, ChatGPT, Claude, or your own bot can start and check your Cloud threads, even with this computer off."
      wideAction
      action={
        <div className="flex shrink-0 items-center gap-1.5">
          <Button type="button" size="sm" variant="ghost" onClick={() => openUrlInExternalBrowser(MCP_GUIDE)}>
            How to connect
            <Icon name="ExternalLink" className="size-3.5" />
          </Button>
          <Button type="button" size="sm" onClick={copy}>
            {copied ? "Copied" : "Copy MCP link"}
          </Button>
        </div>
      }
    />
  );
}

export function ConnectorsSettingsSection() {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [transport, setTransport] = useState<Transport>("http");
  const [authKind, setAuthKind] = useState<AuthMode>("auto");
  const [headerKey, setHeaderKey] = useState("Authorization");
  const [headerValue, setHeaderValue] = useState("");
  const [filter, setFilter] = useState("");
  const [showCustom, setShowCustom] = useState(false);
  const [waiting, setWaiting] = useState<{ id: string; until: number } | null>(null);

  const list = useQuery({
    queryKey: CONNECTORS_KEY,
    queryFn: async ({ signal }) => {
      const reply = (await sdk.cloudroom.connectors({ action: "list" }, signal)) as {
        connectors?: ConnectorSummary[];
        catalog?: ConnectorCatalogItem[];
      };
      return { connectors: reply.connectors ?? [], catalog: reply.catalog ?? [] };
    },
    refetchInterval: (q) => {
      if (!waiting || Date.now() >= waiting.until) return false;
      const rows = q.state.data?.connectors ?? [];
      return rows.some((c) => c.id === waiting.id && c.status === "connected") ? false : 2_000;
    },
    retry: false,
  });

  const connectors = list.data?.connectors ?? [];
  const catalog = list.data?.catalog ?? [];
  const activeWaiting = waiting && !connectors.some((c) => c.id === waiting.id && c.status === "connected") ? waiting : null;

  useEffect(() => {
    if (!activeWaiting) return;
    const left = Math.max(0, activeWaiting.until - Date.now());
    const timer = setTimeout(() => setWaiting(null), left);
    return () => clearTimeout(timer);
  }, [activeWaiting]);

  const invalidate = () => void queryClient.invalidateQueries({ queryKey: CONNECTORS_KEY });
  const patchList = (fn: (rows: ConnectorSummary[]) => ConnectorSummary[]) => {
    queryClient.setQueryData<{ connectors: ConnectorSummary[]; catalog: ConnectorCatalogItem[] }>(
      CONNECTORS_KEY,
      (prev) => (prev ? { ...prev, connectors: fn(prev.connectors) } : prev),
    );
  };

  const add = useMutation({
    onMutate: () => {
      startOAuth.reset();
      refresh.reset();
      remove.reset();
    },
    mutationFn: async (preset?: ConnectorCatalogItem) => {
      if (preset) {
        return (await sdk.cloudroom.connectors({
          action: "add",
          name: preset.slug,
          url: preset.url,
          transport: preset.transport,
          authKind: preset.authKind,
        })) as { connector: ConnectorSummary };
      }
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
    onSuccess: ({ connector }, preset) => {
      if (!preset) {
        setName("");
        setUrl("");
        setHeaderValue("");
      }
      patchList((rows) => (rows.some((c) => c.id === connector.id) ? rows : [...rows, connector]));
      invalidate();
      if (connector.status === "pending" && connector.authKind === "oauth") {
        startOAuth.mutate({ id: connector.id, cleanupOnError: Boolean(preset) });
      }
    },
  });

  const startOAuth = useMutation({
    onMutate: () => {
      add.reset();
      refresh.reset();
      remove.reset();
    },
    mutationFn: async ({ id }: { id: string; cleanupOnError?: boolean }) =>
      (await sdk.cloudroom.connectors({ action: "startOAuth", id })) as { authorizeUrl: string; name: string },
    onSuccess: ({ authorizeUrl }, { id }) => {
      openUrlInExternalBrowser(authorizeUrl);
      if (connectors.find((c) => c.id === id)?.status !== "connected") {
        setWaiting({ id, until: Date.now() + WAIT_MS });
      }
    },
    onError: (_err, { id, cleanupOnError }) => {
      if (!cleanupOnError) return;
      patchList((rows) => rows.filter((c) => c.id !== id));
      void sdk.cloudroom.connectors({ action: "remove", id }).then(invalidate).catch(() => {});
    },
  });

  const refresh = useMutation({
    onMutate: () => {
      add.reset();
      startOAuth.reset();
      remove.reset();
    },
    mutationFn: (id: string) => sdk.cloudroom.connectors({ action: "refresh", id }),
    onSuccess: invalidate,
  });

  const remove = useMutation({
    onMutate: () => {
      add.reset();
      startOAuth.reset();
      refresh.reset();
    },
    mutationFn: (id: string) => sdk.cloudroom.connectors({ action: "remove", id }),
    onSuccess: (_, id) => {
      if (waiting?.id === id) setWaiting(null);
      patchList((rows) => rows.filter((c) => c.id !== id));
      invalidate();
    },
  });

  const problem = errorText(add.error ?? startOAuth.error ?? refresh.error ?? remove.error ?? (list.isError ? list.error : null));
  const canAdd = Boolean(name.trim() && url.trim() && !add.isPending);
  const query = filter.trim().toLowerCase();
  const visibleCatalog = query
    ? catalog.filter((item) => `${item.label} ${item.slug} ${item.description}`.toLowerCase().includes(query))
    : catalog;
  const matchConnected = (item: ConnectorCatalogItem) =>
    connectors.find((c) => c.name.toLowerCase() === item.slug || c.url.replace(/\/$/, "") === item.url.replace(/\/$/, ""));

  return (
    <div className="space-y-5">
      <div className="space-y-1">
        <h2 className="text-base font-semibold text-foreground">Connectors</h2>
        <p className="text-xs text-subtle-foreground">
          Connect an MCP server once here and every agent in Cloudroom (Local and Cloud, any harness) can use it. OAuth tokens stay encrypted on Cloudroom&apos;s servers and refresh automatically.
        </p>
      </div>

      <UseFromAnywhereCard />

      {connectors.length > 0 && (
        <Card
          icon="ElectricPlugs"
          title="Connected"
          description="Agents discover tools via connectors_search, connectors_describe, and connectors_call (or room-cli connectors)."
        >
          <div className="divide-y divide-border border-t border-border">
            {connectors.map((connector) => {
              const isWaiting = activeWaiting?.id === connector.id || (startOAuth.isPending && startOAuth.variables?.id === connector.id);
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
                        onClick={() => startOAuth.mutate({ id: connector.id })}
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
        </Card>
      )}

      {catalog.length > 0 && (
        <Card
          icon="ElectricPlugs"
          title="Popular connectors"
          description="Connect verified remote MCP servers in one click."
        >
          <div className="space-y-3 border-t border-border px-4 py-3.5">
            <Input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Search connectors (Linear, Notion, Stripe, Supabase…)"
              aria-label="Filter popular connectors"
            />
            {!visibleCatalog.length ? (
              <p className="text-xs text-subtle-foreground">No popular connectors match &ldquo;{filter.trim()}&rdquo;. Add any custom HTTPS MCP URL below.</p>
            ) : (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {visibleCatalog.map((item) => {
                  const existing = matchConnected(item);
                  const addingThis = add.isPending && add.variables?.slug === item.slug;
                  const signingThis = existing && (activeWaiting?.id === existing.id || (startOAuth.isPending && startOAuth.variables?.id === existing.id));
                  return (
                    <div key={item.slug} className="flex items-center justify-between gap-2.5 rounded-md border border-border px-3 py-2.5">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-foreground">{item.label}</p>
                        <p className="truncate text-xs text-subtle-foreground">{item.description}</p>
                      </div>
                      {existing?.status === "connected" ? (
                        <span className="shrink-0 text-xs text-subtle-foreground">Connected</span>
                      ) : existing ? (
                        <Button
                          type="button"
                          size="sm"
                          variant={existing.authKind === "oauth" ? "default" : "outline"}
                          disabled={existing.authKind === "oauth" ? Boolean(signingThis) : (refresh.isPending && refresh.variables === existing.id)}
                          onClick={() => (existing.authKind === "oauth" ? startOAuth.mutate({ id: existing.id }) : refresh.mutate(existing.id))}
                        >
                          {existing.authKind === "oauth" ? (signingThis ? "Waiting…" : "Sign in") : "Retry"}
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={add.isPending}
                          onClick={() => add.mutate(item)}
                        >
                          {addingThis ? "Connecting…" : "Connect"}
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </Card>
      )}

      <Card
        icon="Plus"
        title="Custom MCP server"
        description="Paste any remote HTTPS MCP URL. Cloudroom detects MCP OAuth automatically or sends your API key header."
      >
        {!showCustom && (list.isLoading || catalog.length > 0) ? (
          <div className="border-t border-border px-4 py-3">
            <Button type="button" size="sm" variant="outline" onClick={() => setShowCustom(true)}>
              <Icon name="Plus" className="size-3.5" />
              Add custom MCP URL
            </Button>
          </div>
        ) : (
          <form
            className="space-y-3 border-t border-border px-4 py-3.5"
            onSubmit={(event) => {
              event.preventDefault();
              if (canAdd) add.mutate(undefined);
            }}
          >
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Name (e.g. acme)"
                aria-label="Connector name"
              />
              <Input
                className="sm:col-span-2"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://mcp.example.com/mcp"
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
                {add.isPending && !add.variables ? "Adding…" : "Add connector"}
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
        )}
      </Card>

      {list.isLoading && !connectors.length && !catalog.length && (
        <p className="text-xs text-subtle-foreground">Loading connectors…</p>
      )}

      {problem && (
        <p role="alert" className="text-xs text-destructive-text">
          {problem}
        </p>
      )}
    </div>
  );
}
