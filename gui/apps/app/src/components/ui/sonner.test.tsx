// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Toaster,
  toast,
  useSonner,
  type ExternalToast,
} from "@cloudroom/shared-ui/lib/sonner";
import { installPluginRuntime } from "@/lib/plugin-frontend";
import {
  getNotifications,
  resetNotificationStore,
} from "@/lib/notifications/notification-store";

afterEach(() => {
  toast.dismiss();
  resetNotificationStore();
  cleanup();
  vi.restoreAllMocks();
});

function ActiveToastIds() {
  const { toasts } = useSonner();
  return (
    <output data-testid="sonner-ids">
      {toasts.map((t) => t.id).join(",")}
    </output>
  );
}

describe("local sonner port", () => {
  it("supports toast variants, numeric id 0, upserts, useSonner, and getToasts/getHistory", async () => {
    render(
      <>
        <ActiveToastIds />
        <Toaster closeButton richColors />
      </>,
    );

    act(() => {
      toast.message("Initial", { id: 0, duration: Infinity });
      toast.success("Saved", {
        id: "s1",
        description: "Done",
        duration: Infinity,
      });
    });

    await waitFor(() => {
      expect(screen.getByText("Initial")).toBeTruthy();
      expect(screen.getByText("Saved")).toBeTruthy();
      expect(screen.getByText("Done")).toBeTruthy();
    });

    expect(screen.getByTestId("sonner-ids").textContent).toBe("s1,0");
    expect(toast.getToasts().map((t) => t.id)).toContain(0);
    expect(toast.getHistory().some((t) => t.id === "s1")).toBe(true);

    act(() => {
      toast.error("Updated zero", { id: 0, duration: Infinity });
    });
    await waitFor(() => {
      expect(screen.getByText("Updated zero")).toBeTruthy();
    });

    act(() => {
      toast.dismiss("s1");
    });
    await waitFor(() => {
      expect(screen.queryByText("Saved")).toBeNull();
    });
  });

  it("handles toast.promise resolve, HTTP error, rejection, finally, and unwrap", async () => {
    const onFinally = vi.fn();
    render(<Toaster />);

    const okHandle = toast.promise(Promise.resolve("ok-value"), {
      loading: "Running...",
      success: (val) => `Finished ${val}`,
      finally: onFinally,
      duration: Infinity,
    });
    await expect(okHandle.unwrap()).resolves.toBe("ok-value");
    await waitFor(() => {
      expect(screen.getByText("Finished ok-value")).toBeTruthy();
    });
    expect(onFinally).toHaveBeenCalledOnce();

    const httpHandle = toast.promise(
      Promise.resolve({ ok: false, status: 502 }),
      {
        loading: "Fetching...",
        error: (msg) => `HTTP fail: ${String(msg)}`,
        duration: Infinity,
      },
    );
    await expect(httpHandle.unwrap()).resolves.toEqual({
      ok: false,
      status: 502,
    });
    await waitFor(() => {
      expect(
        screen.getByText("HTTP fail: HTTP error! status: 502"),
      ).toBeTruthy();
    });

    const errHandle = toast.promise(Promise.reject(new Error("nope")), {
      loading: "Trying...",
      error: (err) => `Rejected: ${(err as Error).message}`,
      duration: Infinity,
    });
    await expect(errHandle.unwrap()).rejects.toThrow("nope");
    await waitFor(() => {
      expect(screen.getByText("Rejected: nope")).toBeTruthy();
    });
  });

  it("respects action preventDefault, cancel dismissal, and hotkey expand + Escape", async () => {
    const onAction = vi.fn((event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
    });
    const onCancel = vi.fn();
    const opts: ExternalToast = {
      id: "act-1",
      duration: Infinity,
      action: { label: "Keep open", onClick: onAction },
      cancel: { label: "Close now", onClick: onCancel },
    };

    render(<Toaster />);
    act(() => {
      toast.message("First toast", opts);
      toast.message("Second toast", { id: "act-2", duration: Infinity });
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Keep open" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Keep open" }));
    expect(onAction).toHaveBeenCalledOnce();
    expect(screen.getByText("First toast")).toBeTruthy();

    fireEvent.keyDown(document, { altKey: true, code: "KeyT" });
    await waitFor(() => {
      expect(
        document
          .querySelector<HTMLElement>("[data-sonner-toaster]")
          ?.getAttribute("data-lifted"),
      ).toBe("true");
    });

    fireEvent.keyDown(document, { code: "Escape" });
    await waitFor(() => {
      expect(
        document
          .querySelector<HTMLElement>("[data-sonner-toaster]")
          ?.getAttribute("data-lifted"),
      ).toBe("false");
    });

    fireEvent.click(screen.getByRole("button", { name: "Close now" }));
    expect(onCancel).toHaveBeenCalledOnce();
    await waitFor(() => {
      expect(screen.queryByText("First toast")).toBeNull();
    });
  });

  it("detaches the system matchMedia listener when leaving theme='system'", async () => {
    const listeners = new Set<(event: { matches: boolean }) => void>();
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: false,
          media: query,
          onchange: null,
          addEventListener: (
            _type: string,
            fn: (event: { matches: boolean }) => void,
          ) => {
            listeners.add(fn);
          },
          removeEventListener: (
            _type: string,
            fn: (event: { matches: boolean }) => void,
          ) => {
            listeners.delete(fn);
          },
          addListener: () => {},
          removeListener: () => {},
          dispatchEvent: () => true,
        }) as unknown as MediaQueryList,
    );

    const { rerender } = render(<Toaster theme="system" />);
    act(() => {
      toast("Theme test", { duration: Infinity });
    });
    await waitFor(() => {
      expect(
        document
          .querySelector<HTMLElement>("[data-sonner-toaster]")
          ?.getAttribute("data-theme"),
      ).toBe("light");
    });
    expect(listeners.size).toBe(1);

    rerender(<Toaster theme="light" />);
    expect(listeners.size).toBe(0);

    for (const fn of listeners) fn({ matches: true });
    expect(
      document
        .querySelector<HTMLElement>("[data-sonner-toaster]")
        ?.getAttribute("data-theme"),
    ).toBe("light");
  });

  it("populates __roomPluginRuntime.sonner with the host Toaster/useSonner and recording toast", async () => {
    const host = globalThis as typeof globalThis & {
      __roomPluginRuntime?: { sonner?: Record<string, unknown> };
      __bbPluginRuntime?: unknown;
    };
    const prevRoom = host.__roomPluginRuntime;
    const prevBb = host.__bbPluginRuntime;
    delete host.__roomPluginRuntime;
    delete host.__bbPluginRuntime;
    try {
      installPluginRuntime();
      const slot = (
        globalThis as typeof globalThis & {
          __roomPluginRuntime?: { sonner?: Record<string, unknown> };
        }
      ).__roomPluginRuntime?.sonner;
      expect(slot).toBeDefined();
      expect(Object.keys(slot!).sort()).toEqual([
        "Toaster",
        "toast",
        "useSonner",
      ]);
      expect(slot!.Toaster).toBe(Toaster);
      expect(slot!.useSonner).toBe(useSonner);

      render(<Toaster />);
      const runtimeToast = slot!.toast as typeof toast;
      act(() => {
        runtimeToast.success("From plugin runtime", { duration: Infinity });
      });
      await waitFor(() => {
        expect(screen.getByText("From plugin runtime")).toBeTruthy();
      });
      expect(getNotifications().map((n) => n.title)).toContain(
        "From plugin runtime",
      );
    } finally {
      if (prevRoom === undefined) delete host.__roomPluginRuntime;
      else host.__roomPluginRuntime = prevRoom;
      if (prevBb === undefined) delete host.__bbPluginRuntime;
      else host.__bbPluginRuntime = prevBb;
    }
  });
});
