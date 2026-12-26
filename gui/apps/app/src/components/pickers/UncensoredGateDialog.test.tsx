// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudroomUncensoredStatus } from "@cloudroom/sdk";
import { UncensoredGateDialog } from "./UncensoredGateDialog";

vi.mock("@/lib/net/sdk", () => ({ sdk: { cloudroom: { uncensored: vi.fn() } } }));

afterEach(() => {
  cleanup();
  delete (window as { cloudroomNative?: unknown }).cloudroomNative;
  vi.unstubAllGlobals();
});

function renderIneligible() {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}")));
  render(
    <UncensoredGateDialog
      gate={{ kind: "ineligible", status: { eligible: false, accepted: false } as unknown as CloudroomUncensoredStatus }}
      inRouter={false}
      onClose={() => {}}
      onGateChange={() => {}}
      onConfirmed={() => {}}
    />,
  );
}

const billingLinks = () =>
  screen.queryAllByRole("link").filter((link) => /\/billing\b/.test(link.getAttribute("href") ?? ""));

describe("Uncensored dialog's locked state", () => {
  it("offers credits and a plan on the web and desktop", () => {
    renderIneligible();
    expect(screen.getByRole("link", { name: "Add $20 of credits" })).toBeTruthy();
    expect(billingLinks()).toHaveLength(5);
  });

  it("explains the requirement with no purchase links in the native app (#4746)", () => {
    (window as { cloudroomNative?: unknown }).cloudroomNative = { version: 1, platform: "android" };
    renderIneligible();
    expect(screen.getByText("Cloud Credits")).toBeTruthy();
    expect(screen.getByText("Any paid Cloudroom plan")).toBeTruthy();
    expect(billingLinks()).toHaveLength(0);
    expect(screen.queryByText(/^\$(?:10|20|50|100|200)$/)).toBeNull();
  });
});
