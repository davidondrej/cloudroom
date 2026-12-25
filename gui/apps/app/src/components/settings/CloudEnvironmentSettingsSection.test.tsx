// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { sdk } from "@/lib/net/sdk";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";
import { McpCard } from "./CloudEnvironmentSettingsSection";

vi.mock("@/lib/net/sdk", () => ({ sdk: { cloudroom: { macMcpServers: vi.fn(), startMcpSignIn: vi.fn(), setCloudMcp: vi.fn() } } }));
vi.mock("@/lib/links/open-url", () => ({ openUrlInExternalBrowser: vi.fn(async () => true) }));
vi.mock("@/hooks/useHostDaemon", () => ({ useThisComputer: () => "this Mac" }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

// #150: a saved cloud sign-in can expire or be revoked, so it still needs a way to sign in again.
it("lets a cloud MCP server that is already signed in start the sign-in again", async () => {
  vi.mocked(sdk.cloudroom.macMcpServers).mockResolvedValue({ servers: [{ name: "linear", macOnly: false, signIn: "done" }] });
  vi.mocked(sdk.cloudroom.startMcpSignIn).mockResolvedValue({ url: "https://mcp.example.invalid/authorize" });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><MemoryRouter><McpCard envId={null} inCloud={["linear"]} onSaved={() => {}} /></MemoryRouter></QueryClientProvider>);
  fireEvent.click(await screen.findByRole("button", { name: "Sign in again" }));
  await waitFor(() => expect(openUrlInExternalBrowser).toHaveBeenCalledWith("https://mcp.example.invalid/authorize"));
  expect(sdk.cloudroom.startMcpSignIn).toHaveBeenCalledWith("linear");
  client.clear();
});
