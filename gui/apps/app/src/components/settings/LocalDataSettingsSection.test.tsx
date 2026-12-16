// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalDataSettingsSection } from "./LocalDataSettingsSection";

vi.mock("@/lib/browser-local-data", () => ({
  clearCloudroomLocalData: vi.fn(async () => {}),
}));

vi.mock("@/components/ui/app-toast", () => ({
  appToast: { success: vi.fn(), error: vi.fn() },
}));

import { appToast } from "@/components/ui/app-toast";
import { clearCloudroomLocalData } from "@/lib/browser-local-data";

function renderSection() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <LocalDataSettingsSection />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("LocalDataSettingsSection", () => {
  it("asks for confirmation before clearing local data", async () => {
    renderSection();

    fireEvent.click(screen.getByRole("button", { name: "Clear local data" }));

    expect(clearCloudroomLocalData).not.toHaveBeenCalled();
    expect(screen.getByText("Clear local data?")).toBeDefined();
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }),
    );
    expect(clearCloudroomLocalData).not.toHaveBeenCalled();
  });

  it("clears local data and reports success", async () => {
    renderSection();

    fireEvent.click(screen.getByRole("button", { name: "Clear local data" }));
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Clear local data",
      }),
    );

    await waitFor(() => expect(clearCloudroomLocalData).toHaveBeenCalledTimes(1));
    expect(appToast.success).toHaveBeenCalledWith(
      "Local data cleared",
      expect.objectContaining({
        description: expect.stringContaining("Server data was not changed"),
      }),
    );
    expect(screen.queryByText("Clear local data?")).toBeNull();
  });
});
