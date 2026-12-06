// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";
import { makeSystemConfig } from "@/test/fixtures/system-config";
import { MachineAccessControls } from "./MachineAccessSettings";

const state = vi.hoisted(() => ({
  config: undefined as ReturnType<typeof makeSystemConfig> | undefined,
  refetch: vi.fn<() => Promise<{ isError: boolean }>>(),
  mutate: vi.fn(),
  mutateAsync: vi.fn(),
  isPending: false,
}));
vi.mock("@/hooks/queries/system-queries", () => ({
  useSystemConfig: () => ({ data: state.config, refetch: state.refetch }),
}));
vi.mock("@/hooks/mutations/settings-mutations", () => ({
  useUpdateGeneralSettings: () => ({
    isPending: state.isPending,
    mutate: state.mutate,
    mutateAsync: state.mutateAsync,
  }),
}));

beforeEach(() => {
  state.config = undefined;
  state.isPending = false;
  state.refetch.mockReset().mockResolvedValue({ isError: false });
  state.mutate.mockReset();
  state.mutateAsync.mockReset().mockResolvedValue(undefined);
});

afterEach(cleanup);

it("follows access availability through setup, readiness, revocation, and recovery", () => {
  state.config = makeSystemConfig({
    serverAccess: {
      defaultProviderId: "relay",
      effectiveUrl: null,
      urlSource: null,
      providers: [
        {
          id: "relay",
          displayName: "Relay",
          description: "A relay",
          pluginId: "relay-plugin",
          availability: { status: "setup-required", message: "Pair the relay" },
        },
      ],
    },
  });
  const view = () => (
    <MemoryRouter>
      <MachineAccessControls />
    </MemoryRouter>
  );
  const rendered = render(view());
  expect(screen.getByText("Pair the relay")).toBeTruthy();
  expect(screen.queryByText("Ready")).toBeNull();
  const provider = state.config.serverAccess.providers[0]!;
  provider.availability = {
    status: "available",
    serverUrl: "https://relay.example.com",
  };
  rendered.rerender(view());
  expect(screen.getByText("Ready")).toBeTruthy();
  expect(screen.getByText("https://relay.example.com")).toBeTruthy();
  provider.availability = {
    status: "unavailable",
    message: "Credential revoked",
  };
  rendered.rerender(view());
  expect(screen.getByText("Unavailable")).toBeTruthy();
  expect(screen.getByText("Credential revoked")).toBeTruthy();
  expect(screen.queryByText("Ready")).toBeNull();
  provider.availability = { status: "available" };
  rendered.rerender(view());
  expect(screen.getByText("Ready")).toBeTruthy();
  expect(screen.getByText("Ready to add machines.")).toBeTruthy();
  state.config.serverAccess.providers = [];
  rendered.rerender(view());
  expect(
    screen.getByText("This connection method is not installed."),
  ).toBeTruthy();
  expect(screen.queryByText("Ready")).toBeNull();
});

it("handles optimistic provider switches, failed reloads, and direct URL saves", async () => {
  const makeConfig = (defaultProviderId: string) =>
    makeSystemConfig({
      generalSettings: {
        ...makeSystemConfig().generalSettings,
        machineServerUrl: "https://saved.example.com",
      },
      serverAccess: {
        defaultProviderId,
        effectiveUrl: "https://saved.example.com",
        urlSource: "setting",
        providers: [
          {
            id: "direct",
            displayName: "Manual",
            description: "Direct URL",
            pluginId: null,
            availability: null,
          },
          {
            id: "relay",
            displayName: "Relay",
            description: "Managed relay",
            pluginId: "relay-plugin",
            availability: {
              status: "available",
              serverUrl: "https://relay.example.com",
            },
          },
        ],
      },
    });

  state.config = makeConfig("direct");
  const view = () => (
    <MemoryRouter>
      <MachineAccessControls />
    </MemoryRouter>
  );
  const rendered = render(view());

  // Unchanged URL on Enter is ignored; localhost is rejected.
  const input = screen.getByLabelText<HTMLInputElement>("Server address");
  fireEvent.change(input, {
    target: { value: "  https://saved.example.com  " },
  });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(state.mutateAsync).not.toHaveBeenCalled();

  fireEvent.change(input, { target: { value: "http://127.0.0.1:4000" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByRole("alert").textContent).toContain("localhost");

  // Save keeps controls disabled while config reloads after mutation resolves.
  let finishUrlRefetch!: (value: { isError: boolean }) => void;
  state.refetch.mockImplementationOnce(
    () =>
      new Promise<{ isError: boolean }>((resolve) => {
        finishUrlRefetch = resolve;
      }),
  );
  fireEvent.change(input, { target: { value: "https://new.example.com" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(state.refetch).toHaveBeenCalledTimes(1));
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Saving…" }).disabled,
  ).toBe(true);
  finishUrlRefetch({ isError: false });
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy(),
  );

  // Optimistic provider switch rolls back on mutation error, stays on failed reload,
  // and clears cleanly on a successful reload.
  state.mutate.mockImplementationOnce((_payload, opts) =>
    opts?.onError?.(new Error("fail")),
  );
  fireEvent.pointerDown(
    screen.getByRole("button", { name: /Connection method/i }),
    { button: 0 },
  );
  fireEvent.click(await screen.findByText("Relay"));
  expect(screen.getByLabelText("Server address")).toBeTruthy();

  state.refetch.mockResolvedValueOnce({ isError: true });
  state.mutate.mockImplementationOnce((_payload, opts) => opts?.onSuccess?.());
  fireEvent.pointerDown(
    screen.getByRole("button", { name: /Connection method/i }),
    { button: 0 },
  );
  fireEvent.click(await screen.findByText("Relay"));
  await waitFor(() => expect(state.refetch).toHaveBeenCalledTimes(2));
  expect(screen.getByText("https://relay.example.com")).toBeTruthy();

  // After a successful reload, switching back externally to direct does not resurrect Relay.
  state.config = makeConfig("relay");
  rendered.rerender(view());
  state.refetch.mockResolvedValueOnce({ isError: false });
  state.mutate.mockImplementationOnce((_payload, opts) => opts?.onSuccess?.());
  fireEvent.pointerDown(
    screen.getByRole("button", { name: /Connection method/i }),
    { button: 0 },
  );
  fireEvent.click(await screen.findByText("Manual"));
  await waitFor(() => expect(state.refetch).toHaveBeenCalledTimes(3));
  state.config = makeConfig("direct");
  rendered.rerender(view());
  expect(screen.getByLabelText("Server address")).toBeTruthy();
  state.config = makeConfig("relay");
  rendered.rerender(view());
  expect(screen.getByText("https://relay.example.com")).toBeTruthy();
});
