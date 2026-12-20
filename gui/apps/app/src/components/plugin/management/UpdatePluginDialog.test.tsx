// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import {
  EMPTY_PLUGIN_UPDATE_STATE,
  type PluginListItem,
  type PluginUpdateState,
} from "@/hooks/queries/plugin-settings-queries";
import {
  getNotifications,
  resetNotificationStore,
} from "@/lib/notifications/notification-store";
import { UpdatePluginDialog } from "./UpdatePluginDialog";
import { makePluginListItem } from "@/test/fixtures/plugins";

function plugin(updateState: Partial<PluginUpdateState>): PluginListItem {
  return makePluginListItem({
    id: "linear",
    source: "npm:@example/linear@^1.6.0",
    rootDir: "/plugins/linear",
    version: "1.6.2",
    name: "Linear",
    provenance: "catalog",
    catalogEntryId: "linear",
    publisherLabel: "BB Community",
    sourceDisplay: "npm · @bb-plugins/linear · tracks compatible",
    updateState: { ...EMPTY_PLUGIN_UPDATE_STATE, ...updateState },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  cleanup();
  resetNotificationStore();
  vi.unstubAllGlobals();
});

describe("UpdatePluginDialog", () => {
  it("always shows the rollback promise for a compatible update and keeps details collapsed", () => {
    vi.stubGlobal("fetch", vi.fn());
    const { wrapper } = createQueryClientTestHarness();
    render(
      <UpdatePluginDialog
        plugin={plugin({ availableVersion: "1.7.0" })}
        open
        onOpenChange={() => {}}
      />,
      { wrapper },
    );

    expect(
      screen.getByRole("heading", { name: "Update plugin Linear" }),
    ).toBeTruthy();
    expect(screen.getByText("If it fails, 1.6.2 comes back.")).toBeTruthy();
    expect(
      screen
        .getByRole("button", { name: "1.6.2 → 1.7.0. Details" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("says why an incompatible version can't be installed, and offers no update", () => {
    vi.stubGlobal("fetch", vi.fn());
    const { wrapper } = createQueryClientTestHarness();
    render(
      <UpdatePluginDialog
        plugin={plugin({
          blockedVersion: "1.9.0",
          blockedReasons: ["needs bb >= 0.15 — you have 0.14.1"],
        })}
        open
        onOpenChange={() => {}}
      />,
      { wrapper },
    );

    expect(
      screen.getByText("1.9.0 doesn't run on this Cloudroom. You keep 1.6.2."),
    ).toBeTruthy();
    expect(screen.getByText("needs bb >= 0.15 — you have 0.14.1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
  });

  it("opens persisted failure details and retries an available update", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        applied: true,
        from: { version: "1.6.2", display: "1.6.2" },
        to: { version: "1.8.0", display: "1.8.0" },
        outcome: "updated",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const onOpenChange = vi.fn();
    const { wrapper } = createQueryClientTestHarness();
    const failedAt = new Date(2026, 6, 22).getTime();
    render(
      <UpdatePluginDialog
        plugin={plugin({
          availableVersion: "1.8.0",
          lastFailure: {
            version: "1.7.0",
            at: failedAt,
            detail: "factory threw during activation",
          },
        })}
        open
        onOpenChange={onOpenChange}
      />,
      { wrapper },
    );

    expect(
      screen.getByRole("heading", { name: "Update failed Linear" }),
    ).toBeTruthy();
    expect(screen.getByText("1.7.0 failed on Jul 22, 2026")).toBeTruthy();
    expect(
      screen.getByText("It couldn't start, so 1.6.2 and its data are back."),
    ).toBeTruthy();
    expect(screen.getByText("factory threw during activation")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Try 1.8.0" }));

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("keeps a persisted failure actionable without offering an unavailable retry", () => {
    vi.stubGlobal("fetch", vi.fn());
    const { wrapper } = createQueryClientTestHarness();
    render(
      <UpdatePluginDialog
        plugin={plugin({
          lastFailure: {
            version: "1.7.0",
            at: null,
            detail: "factory threw during activation",
          },
        })}
        open
        onOpenChange={() => {}}
      />,
      { wrapper },
    );

    expect(
      screen.getByText("You can try again when a new version is out."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Try/ })).toBeNull();
  });

  it("shows a rolled-back update as failed, with the version that is back", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          applied: false,
          from: { version: "1.6.2", display: "1.6.2" },
          to: { version: "1.7.0", display: "1.7.0" },
          outcome: "rolled-back",
          detail: "factory threw during activation",
        }),
      ),
    );
    const { wrapper } = createQueryClientTestHarness();
    render(
      <UpdatePluginDialog
        plugin={plugin({ availableVersion: "1.7.0" })}
        open
        onOpenChange={() => {}}
      />,
      { wrapper },
    );

    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    expect(
      await screen.findByRole("heading", { name: "Update failed Linear" }),
    ).toBeTruthy();
    expect(screen.getByText("factory threw during activation")).toBeTruthy();
    expect(
      screen.getByText("It couldn't start, so 1.6.2 and its data are back."),
    ).toBeTruthy();
  });

  it("records one alert when an update request fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ error: "plugin source is unavailable" }, 502),
      ),
    );
    const { wrapper } = createQueryClientTestHarness();
    render(
      <UpdatePluginDialog
        plugin={plugin({ availableVersion: "1.7.0" })}
        open
        onOpenChange={() => {}}
      />,
      { wrapper },
    );

    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await vi.waitFor(() => {
      expect(getNotifications()).toHaveLength(1);
    });
    const notification = getNotifications()[0];
    expect(notification?.title).toBe("Plugin update failed");

    render(<MemoryRouter>{notification?.description}</MemoryRouter>);
    expect(
      screen.getByRole("link", { name: "Linear" }).getAttribute("href"),
    ).toBe("/settings/plugins/linear");
    expect(
      screen.getByRole("link", { name: "Linear" }).parentElement?.textContent,
    ).toBe("Linear — plugin source is unavailable");
  });

  it("treats a malformed 2xx update response as an error, never success", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ status: "ok" })),
    );
    const { wrapper } = createQueryClientTestHarness();
    render(
      <UpdatePluginDialog
        plugin={plugin({ availableVersion: "1.7.0" })}
        open
        onOpenChange={() => {}}
      />,
      { wrapper },
    );

    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await vi.waitFor(() => {
      expect(
        (screen.getByRole("button", { name: "Update" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
    });
    expect(
      screen.getByRole("heading", { name: "Update plugin Linear" }),
    ).toBeTruthy();
  });
});
