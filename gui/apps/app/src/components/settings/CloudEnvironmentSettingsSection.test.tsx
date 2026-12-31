// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CloudEnvironment, CloudSkills } from "@cloudroom/sdk/browser";
import { CloudEnvironmentSettingsSection } from "./CloudEnvironmentSettingsSection";

const mocks = vi.hoisted(() => {
  const cloudroom = {
    environment: vi.fn(),
    updateEnvironment: vi.fn(),
    status: vi.fn(),
    githubAuth: vi.fn(),
    githubAccount: vi.fn(),
    gitlabConnection: vi.fn(),
    cloudSkills: vi.fn(),
    setCloudSkills: vi.fn(),
    macMcpServers: vi.fn(),
    macVariables: vi.fn(),
    importMacVariables: vi.fn(),
    macClis: vi.fn(),
  };
  return { connection: vi.fn(), cloudroom };
});
vi.mock("@/lib/app-surface", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/app-surface")>()),
  fetchWithAppSurface: mocks.connection,
}));
vi.mock("@/lib/sdk", () => ({ sdk: { cloudroom: mocks.cloudroom } }));
vi.mock("@/hooks/useHostDaemon", () => ({
  useThisComputer: () => "this computer",
}));
vi.mock("@/hooks/queries/plugin-settings-queries", () => ({
  usePluginList: () => ({ data: undefined }),
}));

const accountA = { id: "8aab32bf-b697-47e0-b7d3-9868c039930a" };
const accountB = { id: "1af80e45-03f1-45fd-9a81-f40b0e7a24d0" };
const revisionA = "a".repeat(64);
const revisionB = "b".repeat(64);
const disconnected = {
  account: null,
  error: "Sign in to use it",
  model: null,
  projectId: null,
  ready: false,
  repository: null,
  selfHosted: false,
  signedOut: true,
};
const privateReady = {
  ...disconnected,
  ready: true,
  selfHosted: true,
  error: null,
};
const vendor = (account = accountA) => ({
  ...disconnected,
  account,
  environmentRevision: account.id === accountA.id ? revisionA : revisionB,
  error: null,
  ready: true,
  signedOut: false,
});
const environment: CloudEnvironment = {
  variables: [],
  repos: [],
  setup: "# safe fixture",
  mcp: [],
  repoSync: [],
  commitEmail: "",
};
function response(value: unknown) {
  return new Response(JSON.stringify(value));
}
function buildClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
}
function show(client = buildClient()) {
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <CloudEnvironmentSettingsSection />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return client;
}
function requestsStayedLocal() {
  expect(
    mocks.connection.mock.calls.every(([url]) => url === "/api/v1/cloudroom"),
  ).toBe(true);
  for (const request of Object.values(mocks.cloudroom))
    expect(request).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.cloudroom.environment.mockResolvedValue(environment);
  mocks.cloudroom.updateEnvironment.mockResolvedValue(environment);
  mocks.cloudroom.status.mockResolvedValue({
    account: accountA,
    ready: true,
    copyLogins: false,
  });
  mocks.cloudroom.githubAuth.mockResolvedValue({ state: "disconnected" });
  mocks.cloudroom.gitlabConnection.mockResolvedValue({ available: false });
  mocks.cloudroom.cloudSkills.mockResolvedValue({ skills: [] });
  mocks.cloudroom.macMcpServers.mockResolvedValue({ servers: [] });
  mocks.cloudroom.macVariables.mockResolvedValue({ names: [] });
  mocks.cloudroom.macClis.mockResolvedValue({ clis: [] });
});
afterEach(cleanup);

it("shows the first-party availability but makes no upstream request while connection is loading", async () => {
  mocks.connection.mockReturnValue(new Promise(() => {}));
  show();

  await waitFor(() => expect(mocks.connection).toHaveBeenCalledOnce());
  expect(
    screen.getByRole("heading", { name: "bapX Agent Cloud" }),
  ).toBeTruthy();
  expect(screen.getByText("Coming soon")).toBeTruthy();
  expect(screen.getByText("Checking Private Core readiness…")).toBeTruthy();
  expect(screen.queryByText(/subscribe|upgrade|checkout|buy now/i)).toBeNull();
  requestsStayedLocal();
});

it.each([
  ["signed out", disconnected, "Not connected"],
  ["private ready", privateReady, "Ready"],
  [
    "private unavailable",
    { ...privateReady, ready: false, error: "offline" },
    "Unavailable",
  ],
  ["unknown identity", { ...vendor(), account: undefined }, "Not connected"],
  ["malformed identity", vendor({ id: "not-an-account" }), "Not connected"],
  [
    "contradictory signed-out account",
    { ...vendor(), signedOut: true },
    "Not connected",
  ],
  [
    "unavailable upstream connection",
    { ...vendor(), ready: false, error: "unavailable" },
    "Not connected",
  ],
  [
    "private status with an account",
    { ...privateReady, account: accountA },
    "Ready",
  ],
])(
  "does not mount any upstream controls: %s",
  async (_state, snapshot, privateStatus) => {
    mocks.connection.mockResolvedValue(response(snapshot));
    show();

    await screen.findByText(privateStatus);
    expect(
      screen.queryByRole("heading", { name: "Cloudroom account environment" }),
    ).toBeNull();
    requestsStayedLocal();
  },
);

it("does not treat a status error or cached last account as authorization", async () => {
  const client = buildClient();
  client.setQueryData(["cloudroom-connection"], vendor());
  mocks.connection.mockRejectedValue(new Error("Local status unavailable"));
  show(client);

  await screen.findByText("Could not verify the connection.");
  expect(
    screen.queryByRole("heading", { name: "Cloudroom account environment" }),
  ).toBeNull();
  requestsStayedLocal();
});

it("separates established vendor controls and saves only there", async () => {
  // Sandbox-only accounts are verified by the existing status route without
  // the selfHosted and signedOut fields from the private-Core branch.
  mocks.connection.mockImplementation(async () =>
    response({ ...vendor(), selfHosted: undefined, signedOut: undefined }),
  );
  show();

  expect(
    await screen.findByRole("heading", {
      name: "Cloudroom account environment",
    }),
  ).toBeTruthy();
  expect(screen.getByText("Coming soon")).toBeTruthy();
  expect(
    screen.queryByText(/already installed|subscribe|upgrade|checkout/i),
  ).toBeNull();
  expect(mocks.cloudroom.environment).toHaveBeenCalledWith(expect.any(AbortSignal), revisionA);
  const script = await screen.findByLabelText("Setup script");
  fireEvent.change(script, { target: { value: "# updated fixture" } });
  fireEvent.click(screen.getByRole("button", { name: "Save script" }));
  await waitFor(() =>
    expect(mocks.cloudroom.updateEnvironment).toHaveBeenCalledWith({
      action: "setup",
      setup: "# updated fixture",
    }, revisionA),
  );
});

it("does not render the old environment when the verified account changes or signs out", async () => {
  const client = buildClient();
  let snapshot: ReturnType<typeof vendor> | typeof disconnected = vendor();
  mocks.connection.mockImplementation(async () => response(snapshot));
  mocks.cloudroom.environment
    .mockResolvedValueOnce(environment)
    .mockReturnValue(new Promise(() => {}));
  show(client);
  expect(await screen.findByDisplayValue("# safe fixture")).toBeTruthy();

  snapshot = vendor(accountB);
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["cloudroom-connection"] });
  });
  await screen.findByText("Loading your Cloudroom account environment…");
  expect(screen.queryByDisplayValue("# safe fixture")).toBeNull();

  snapshot = disconnected;
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["cloudroom-connection"] });
  });
  await waitFor(() =>
    expect(
      screen.queryByRole("heading", { name: "Cloudroom account environment" }),
    ).toBeNull(),
  );
  expect(screen.queryByDisplayValue("# safe fixture")).toBeNull();
});

it("does not accept a non-success HTTP response as account verification", async () => {
  mocks.connection.mockResolvedValue(
    new Response(JSON.stringify(vendor()), { status: 503 }),
  );
  show();

  await screen.findByText("Could not verify the connection.");
  expect(
    screen.queryByRole("heading", { name: "Cloudroom account environment" }),
  ).toBeNull();
  requestsStayedLocal();
});

it("removes vendor controls if refreshing a previously validated account fails", async () => {
  const client = buildClient();
  mocks.connection.mockImplementation(async () => response(vendor()));
  show(client);
  expect(await screen.findByDisplayValue("# safe fixture")).toBeTruthy();

  mocks.connection.mockRejectedValue(new Error("Local status unavailable"));
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["cloudroom-connection"] });
  });
  await screen.findByText("Could not verify the connection.");
  expect(
    screen.queryByRole("heading", { name: "Cloudroom account environment" }),
  ).toBeNull();
  expect(screen.queryByRole("button", { name: "Save script" })).toBeNull();
});

it("ignores obsolete ownership and keeps a late legacy skill response in its verified account cache", async () => {
  const client = buildClient();
  const skillsA = ["cloudroom-cloud-skills", accountA.id];
  const skillsB = ["cloudroom-cloud-skills", accountB.id];
  const skill = (name: string, cloud = false): CloudSkills => ({
    auto: false, issue: null, localOnly: true, skills: [{ name, cloud, description: "Local fixture skill" }],
  });
  const aOriginal = skill("account-a-skill");
  const aUpdated = skill("account-a-skill", true);
  const b = skill("account-b-skill");
  let snapshot = vendor(accountA);
  mocks.connection.mockImplementation(async () => response(snapshot));
  // An older service may still include retired fields. They must neither hide
  // the legacy controls nor start a claim.
  mocks.cloudroom.cloudSkills
    .mockResolvedValueOnce({ ...aOriginal, owner: { id: "retired", name: "Retired computer" }, computerId: "local" })
    .mockResolvedValue(b);
  let finish!: (value: CloudSkills) => void;
  mocks.cloudroom.setCloudSkills.mockReturnValue(new Promise<CloudSkills>((resolve) => { finish = resolve; }));
  show(client);

  const aButton = await screen.findByRole("button", { name: "account-a-skill" });
  expect(screen.queryByText(/Retired computer/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Use this computer" })).toBeNull();
  expect(screen.getByText("Cloud skill copying is paused. Choices are saved only on this computer.")).toBeTruthy();
  fireEvent.click(aButton);
  await waitFor(() => expect(mocks.cloudroom.setCloudSkills).toHaveBeenCalledExactlyOnceWith({
    names: ["account-a-skill"], cloud: true,
  }));

  snapshot = vendor(accountB);
  await act(async () => { await client.invalidateQueries({ queryKey: ["cloudroom-connection"] }); });
  expect(await screen.findByRole("button", { name: "account-b-skill" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "account-a-skill" })).toBeNull();

  await act(async () => { finish(aUpdated); });
  await waitFor(() => expect(client.getQueryData(skillsA)).toEqual(aUpdated));
  expect(client.getQueryData(skillsB)).toEqual(b);
  expect(client.getQueryData(["cloudroom-cloud-skills"])).toBeUndefined();
  expect(client.getQueryData(["cloudroom-environment", accountB.id, revisionB])).toEqual(environment);
  expect(client.getQueryData(["cloudroom-environment"])).toBeUndefined();
  expect(screen.queryByRole("button", { name: "account-a-skill" })).toBeNull();
  expect(screen.getByRole("button", { name: "account-b-skill" }).getAttribute("aria-pressed")).toBe("false");
});

it("keeps legacy skill controls disabled when dev sync targets production", async () => {
  mocks.connection.mockResolvedValue(response(vendor()));
  mocks.cloudroom.cloudSkills.mockResolvedValue({
    auto: false, issue: null, localOnly: true, devBlocked: true,
    skills: [{ name: "blocked-fixture-skill", cloud: false, description: "Fixture" }],
  } satisfies CloudSkills);
  show();

  const skillButton = await screen.findByRole("button", { name: "blocked-fixture-skill" }) as HTMLButtonElement;
  expect(skillButton.disabled).toBe(true);
  expect(screen.getByRole("switch", { name: "Select new local skills automatically" }).getAttribute("disabled")).not.toBeNull();
  expect(screen.getByText("Dev build: production cloud sync is blocked and these settings are read-only.")).toBeTruthy();
  fireEvent.click(skillButton);
  expect(mocks.cloudroom.setCloudSkills).not.toHaveBeenCalled();
});

it("does not send skill edits to an older server that may still upload on save", async () => {
  mocks.connection.mockResolvedValue(response(vendor()));
  mocks.cloudroom.cloudSkills.mockResolvedValue({
    auto: true, issue: null,
    skills: [{ name: "older-server-skill", cloud: true, description: "Fixture" }],
  } satisfies CloudSkills);
  show();

  const skillButton = await screen.findByRole("button", { name: "older-server-skill" }) as HTMLButtonElement;
  expect(skillButton.disabled).toBe(true);
  expect(screen.getByText(/choices are read-only until it is updated/)).toBeTruthy();
  fireEvent.click(skillButton);
  expect(mocks.cloudroom.setCloudSkills).not.toHaveBeenCalled();
});

it("does not open account settings without a current session revision", async () => {
  mocks.connection.mockImplementation(async () =>
    response({ ...vendor(), environmentRevision: null }),
  );
  show();
  await screen.findByText("Separate upstream service. Its settings are available only with a verified Cloudroom account connection.");
  requestsStayedLocal();
});


it("imports an offered local variable using the displayed account revision", async () => {
  mocks.connection.mockImplementation(async () => response(vendor()));
  mocks.cloudroom.macVariables.mockResolvedValue({ names: ["BAPX_QA_FIXTURE"] });
  mocks.cloudroom.importMacVariables.mockResolvedValue(environment);
  show();
  const imports = await screen.findAllByRole("button", { name: /^Import$/ });
  fireEvent.click(imports[0]!);
  await waitFor(() => expect(mocks.cloudroom.importMacVariables).toHaveBeenCalledWith(["BAPX_QA_FIXTURE"], revisionA));
});
