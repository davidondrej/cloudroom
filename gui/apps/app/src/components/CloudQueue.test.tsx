import { legacyThreadUsageAccountId } from "@/lib/legacy-credit-visibility";
// @vitest-environment jsdom

import { TooltipProvider } from "@cloudroom/shared-ui/tooltip";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PlanCard } from "./CloudQueue.js";

const mocks = vi.hoisted(() => ({
  useCloudroomAccount: vi.fn(),
  useHiddenUntil: vi.fn(),
}));
vi.mock("@/hooks/queries/cloudroom-queries", () => ({
  useCloudroomAccount: mocks.useCloudroomAccount,
}));
vi.mock("@/lib/popups", () => ({
  useHiddenUntil: mocks.useHiddenUntil,
  usePopup: vi.fn(),
  useCreditsCohort: vi.fn(),
}));
vi.mock("@/lib/upgrade-prompt", () => ({
  openUpgrade: vi.fn(),
  useUpgradePromptViewed: vi.fn(),
}));

const usage = { plan: "free", credits: 90, creditsLimit: 100 };
const linked = { account: { id: "fixture" }, planUsage: usage };
afterEach(cleanup);

function show(account: unknown, hidden = false) {
  mocks.useCloudroomAccount.mockReturnValue({ data: account });
  mocks.useHiddenUntil.mockReturnValue({ hidden, show: vi.fn(), hideFor: vi.fn() });
  render(<TooltipProvider><PlanCard /></TooltipProvider>);
}

it("does not introduce upstream-branded billing labels to the existing linked-account meter", () => {
  show(linked);
  expect(screen.getByRole("region", { name: "Free plan" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Get more credits" })).toBeTruthy();
});

it("keeps existing compact meter labels instead of upstream branding", () => {
  show(linked, true);
  expect(screen.getByRole("button", { name: /Free/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Upgrade" })).toBeTruthy();
});

it.each([{ account: null }, { signedOut: true }, { selfHosted: true }])(
  "does not present a stale linked-account meter on an unrelated connection: %j",
  (overrides) => {
    show({ ...linked, ...overrides });
    expect(screen.queryByText(/Free plan/)).toBeNull();
    expect(screen.queryByText(/Get more credits/)).toBeNull();
  },
);

it("keeps linked-provider thread usage out of loop-only and unrelated account views", () => {
  expect(legacyThreadUsageAccountId(linked, true)).toBe("fixture");
  expect(legacyThreadUsageAccountId(linked, false)).toBeNull();
  expect(legacyThreadUsageAccountId(undefined, true)).toBeNull();
  expect(legacyThreadUsageAccountId({ ...linked, account: null }, true)).toBeNull();
  expect(legacyThreadUsageAccountId({ ...linked, signedOut: true }, true)).toBeNull();
  expect(legacyThreadUsageAccountId({ ...linked, selfHosted: true }, true)).toBeNull();
});
