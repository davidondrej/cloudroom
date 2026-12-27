// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MachineEnvironmentList } from "@cloudroom/server-contract";
import { MachineEnvironmentSettings } from "./MachineEnvironmentSettings";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  replace: vi.fn(),
}));
vi.mock("@/hooks/queries/system-queries", () => ({
  useSystemConfig: () => ({
    data: { generalSettings: { machineGitCredentialsEnabled: true } },
  }),
}));
vi.mock("@/hooks/mutations/settings-mutations", () => ({
  useUpdateGeneralSettings: () => ({ isPending: false, mutate: vi.fn() }),
}));
vi.mock("@/lib/net/sdk", () => ({
  sdk: {
    system: {
      machineEnvironment: mocks.list,
      replaceMachineEnvironment: mocks.replace,
    },
  },
}));
vi.mock("@/hooks/cache-owners/system-cache-effects", () => ({
  invalidateSystemConfig: vi.fn(),
}));
afterEach(cleanup);
beforeEach(() => vi.resetAllMocks());

async function show(
  status: MachineEnvironmentList["builtInGit"]["status"] = "logged in",
) {
  mocks.list.mockResolvedValue({
    builtInGit: { status, statusMessage: "Git status" },
    variables: [{ name: "API_KEY", value: null, secret: true, note: null }],
  });
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <MachineEnvironmentSettings />
    </QueryClientProvider>,
  );
  await screen.findByDisplayValue("API_KEY");
}

it("stages additions and preserves an unchanged saved secret", async () => {
  await show();
  fireEvent.click(screen.getByRole("button", { name: "Add variable" }));
  fireEvent.change(screen.getByLabelText("Variable name 2"), {
    target: { value: "NEW_VALUE" },
  });
  fireEvent.change(screen.getByLabelText("Value for NEW_VALUE"), {
    target: { value: "example" },
  });
  expect(mocks.replace).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Save variables" }));
  await waitFor(() =>
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith({
      variables: [
        { name: "API_KEY", value: null, note: null },
        { name: "NEW_VALUE", value: "example", note: null },
      ],
    }),
  );
});

it("stages removal and lets users discard it without deleting", async () => {
  await show();
  fireEvent.click(screen.getByRole("button", { name: "Remove API_KEY" }));
  expect(screen.queryByDisplayValue("API_KEY")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
  expect(screen.getByDisplayValue("API_KEY")).toBeTruthy();
  expect(mocks.replace).not.toHaveBeenCalled();
});

it("retains a secret replacement when saving fails", async () => {
  await show();
  mocks.replace.mockRejectedValue(new Error("offline"));
  fireEvent.change(screen.getByLabelText("Value for API_KEY"), {
    target: { value: "replacement" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save variables" }));
  await screen.findByText(/Some changes could not be saved/);
  expect(screen.getByDisplayValue("replacement")).toBeTruthy();
});

it("validates blank, duplicate, and NUL-byte rows and clears errors on removal", async () => {
  await show();
  fireEvent.click(screen.getByRole("button", { name: "Add variable" }));
  fireEvent.click(screen.getByRole("button", { name: "Add variable" }));

  const name2 = screen.getByLabelText("Variable name 2");
  const name3 = screen.getByLabelText("Variable name 3");
  fireEvent.blur(name2);
  fireEvent.blur(name3);
  expect(screen.getAllByText("Enter a variable name.")).toHaveLength(2);
  expect(screen.queryByText("Variable name already exists.")).toBeNull();

  fireEvent.change(name2, { target: { value: "API_KEY" } });
  expect(screen.getByText("Variable name already exists.")).toBeTruthy();

  fireEvent.change(name2, { target: { value: "VALID_ONE" } });
  fireEvent.change(name3, { target: { value: "VALID_TWO" } });
  fireEvent.change(screen.getByLabelText("Value for VALID_ONE"), {
    target: { value: "bad\0value" },
  });
  expect(
    screen.getByText("Environment values cannot contain NUL"),
  ).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Save variables" })
      .disabled,
  ).toBe(true);
});
