// @vitest-environment jsdom
import * as React from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import * as AlertDialogPrimitive from "@cloudroom/shared-ui/lib/alert-dialog-primitive";
import { installPluginRuntime } from "@/lib/plugin-frontend";

class ErrorBoundary extends React.Component<
  { onError: (error: Error) => void; children: React.ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(error: Error) {
    this.props.onError(error);
  }
  render() {
    return this.state.hasError ? null : this.props.children;
  }
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("alert-dialog-primitive local port", () => {
  it("exposes the full @radix-ui/react-alert-dialog 1.1.19 runtime surface", () => {
    expect(Object.keys(AlertDialogPrimitive).sort()).toEqual([
      "Action",
      "AlertDialog",
      "AlertDialogAction",
      "AlertDialogCancel",
      "AlertDialogContent",
      "AlertDialogDescription",
      "AlertDialogOverlay",
      "AlertDialogPortal",
      "AlertDialogTitle",
      "AlertDialogTrigger",
      "Cancel",
      "Content",
      "Description",
      "Overlay",
      "Portal",
      "Root",
      "Title",
      "Trigger",
      "createAlertDialogScope",
    ]);
    expect(AlertDialogPrimitive.Root).toBe(AlertDialogPrimitive.AlertDialog);
    expect(AlertDialogPrimitive.Trigger).toBe(
      AlertDialogPrimitive.AlertDialogTrigger,
    );
    expect(AlertDialogPrimitive.Portal).toBe(
      AlertDialogPrimitive.AlertDialogPortal,
    );
    expect(AlertDialogPrimitive.Overlay).toBe(
      AlertDialogPrimitive.AlertDialogOverlay,
    );
    expect(AlertDialogPrimitive.Content).toBe(
      AlertDialogPrimitive.AlertDialogContent,
    );
    expect(AlertDialogPrimitive.Action).toBe(
      AlertDialogPrimitive.AlertDialogAction,
    );
    expect(AlertDialogPrimitive.Cancel).toBe(
      AlertDialogPrimitive.AlertDialogCancel,
    );
    expect(AlertDialogPrimitive.Title).toBe(
      AlertDialogPrimitive.AlertDialogTitle,
    );
    expect(AlertDialogPrimitive.Description).toBe(
      AlertDialogPrimitive.AlertDialogDescription,
    );
    expect(AlertDialogPrimitive.createAlertDialogScope.scopeName).toBe(
      "AlertDialog",
    );
    expect(AlertDialogPrimitive.AlertDialog.displayName).toBe("AlertDialog");
    expect(AlertDialogPrimitive.AlertDialogContent.displayName).toBe(
      "AlertDialogContent",
    );
    expect(AlertDialogPrimitive.AlertDialogCancel.displayName).toBe(
      "AlertDialogCancel",
    );
  });

  it("focuses Cancel with preventScroll, blocks outside dismissal, and closes via Cancel/Action/Escape", () => {
    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");
    const onOpenChange = vi.fn();

    try {
      const view = render(
        <div>
          <button data-testid="outside" type="button">
            Outside
          </button>
          <AlertDialogPrimitive.Root onOpenChange={onOpenChange}>
            <AlertDialogPrimitive.Trigger data-testid="trigger">
              Open
            </AlertDialogPrimitive.Trigger>
            <AlertDialogPrimitive.Portal>
              <AlertDialogPrimitive.Overlay data-testid="overlay" />
              <AlertDialogPrimitive.Content data-testid="content">
                <AlertDialogPrimitive.Title data-testid="title">
                  Delete item?
                </AlertDialogPrimitive.Title>
                <AlertDialogPrimitive.Description data-testid="desc">
                  This cannot be undone.
                </AlertDialogPrimitive.Description>
                <AlertDialogPrimitive.Cancel data-testid="cancel">
                  Cancel
                </AlertDialogPrimitive.Cancel>
                <AlertDialogPrimitive.Action data-testid="action">
                  Delete
                </AlertDialogPrimitive.Action>
              </AlertDialogPrimitive.Content>
            </AlertDialogPrimitive.Portal>
          </AlertDialogPrimitive.Root>
        </div>,
      );

      fireEvent.click(view.getByTestId("trigger"));
      const content = document.querySelector(
        '[data-testid="content"]',
      ) as HTMLElement;
      const cancel = document.querySelector(
        '[data-testid="cancel"]',
      ) as HTMLButtonElement;
      const title = document.querySelector(
        '[data-testid="title"]',
      ) as HTMLElement;
      const desc = document.querySelector(
        '[data-testid="desc"]',
      ) as HTMLElement;

      expect(content).not.toBeNull();
      expect(content.getAttribute("role")).toBe("alertdialog");
      expect(content.getAttribute("aria-labelledby")).toBe(title.id);
      expect(content.getAttribute("aria-describedby")).toBe(desc.id);
      expect(document.activeElement).toBe(cancel);
      expect(
        focusSpy.mock.calls.some(
          (args) =>
            (args[0] as FocusOptions | undefined)?.preventScroll === true,
        ),
      ).toBe(true);

      // Outside clicks must not dismiss an AlertDialog.
      fireEvent.pointerDown(view.getByTestId("outside"));
      fireEvent.click(view.getByTestId("outside"));
      expect(document.querySelector('[data-testid="content"]')).not.toBeNull();

      // Cancel closes.
      fireEvent.click(cancel);
      expect(document.querySelector('[data-testid="content"]')).toBeNull();
      expect(onOpenChange).toHaveBeenLastCalledWith(false);

      // Reopen and close via Action.
      fireEvent.click(view.getByTestId("trigger"));
      expect(document.querySelector('[data-testid="content"]')).not.toBeNull();
      fireEvent.click(
        document.querySelector('[data-testid="action"]') as HTMLButtonElement,
      );
      expect(document.querySelector('[data-testid="content"]')).toBeNull();

      // Reopen and close via Escape.
      fireEvent.click(view.getByTestId("trigger"));
      const reopened = document.querySelector(
        '[data-testid="content"]',
      ) as HTMLElement;
      fireEvent.keyDown(reopened, { key: "Escape" });
      expect(document.querySelector('[data-testid="content"]')).toBeNull();
    } finally {
      focusSpy.mockRestore();
    }
  });

  it("respects caller onOpenAutoFocus preventDefault and enforces modal/outside-dismissal guards", () => {
    const callerOutside = vi.fn();
    let extraBtn: HTMLButtonElement | null = null;

    render(
      <AlertDialogPrimitive.Root
        defaultOpen
        {...({ modal: false } as Record<string, unknown>)}
      >
        <AlertDialogPrimitive.Portal>
          <AlertDialogPrimitive.Content
            data-testid="content"
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              extraBtn?.focus();
            }}
            {...({
              onPointerDownOutside: callerOutside,
              onInteractOutside: callerOutside,
            } as Record<string, unknown>)}
          >
            <AlertDialogPrimitive.Title>Title</AlertDialogPrimitive.Title>
            <AlertDialogPrimitive.Description>
              Desc
            </AlertDialogPrimitive.Description>
            <button
              ref={(el) => {
                extraBtn = el;
              }}
              data-testid="custom-focus"
              type="button"
            >
              Custom
            </button>
            <AlertDialogPrimitive.Cancel data-testid="cancel">
              Cancel
            </AlertDialogPrimitive.Cancel>
          </AlertDialogPrimitive.Content>
        </AlertDialogPrimitive.Portal>
      </AlertDialogPrimitive.Root>,
    );

    expect(document.activeElement).toBe(extraBtn);
    fireEvent.pointerDown(document.body);
    expect(callerOutside).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="content"]')).not.toBeNull();
  });

  it("throws the exact Radix error when AlertDialogCancel renders outside AlertDialogContent", () => {
    let caught: Error | null = null;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      render(
        <ErrorBoundary
          onError={(err) => {
            caught = err;
          }}
        >
          <AlertDialogPrimitive.Root open>
            <AlertDialogPrimitive.Cancel>Cancel</AlertDialogPrimitive.Cancel>
          </AlertDialogPrimitive.Root>
        </ErrorBoundary>,
      );
    } finally {
      errorSpy.mockRestore();
    }
    expect((caught as Error | null)?.message).toBe(
      "`AlertDialogCancel` must be used within `AlertDialogContent`",
    );
  });

  it("runs React 19 ref cleanup functions and isolates nested Dialog / scoped AlertDialog contexts", () => {
    const cleanups: string[] = [];
    const useInnerScope = AlertDialogPrimitive.createAlertDialogScope();

    function NestedHarness() {
      const innerScope = useInnerScope(undefined);
      const contentRef = React.useCallback(() => {
        return () => {
          cleanups.push("content");
        };
      }, []);
      const cancelRef = React.useCallback(() => {
        return () => {
          cleanups.push("cancel");
        };
      }, []);

      return (
        <DialogPrimitive.Root defaultOpen>
          <DialogPrimitive.Portal>
            <DialogPrimitive.Content data-testid="outer-dialog">
              <DialogPrimitive.Title>Outer Dialog</DialogPrimitive.Title>
              <DialogPrimitive.Description>
                Outer Dialog Description
              </DialogPrimitive.Description>
              <AlertDialogPrimitive.Root defaultOpen>
                <AlertDialogPrimitive.Portal>
                  <AlertDialogPrimitive.Content
                    ref={contentRef}
                    data-testid="outer-alert"
                  >
                    <AlertDialogPrimitive.Title>
                      Outer Alert
                    </AlertDialogPrimitive.Title>
                    <AlertDialogPrimitive.Description>
                      Outer Alert Description
                    </AlertDialogPrimitive.Description>
                    <AlertDialogPrimitive.Cancel
                      ref={cancelRef}
                      data-testid="outer-cancel"
                    >
                      Close Outer Alert
                    </AlertDialogPrimitive.Cancel>
                    <AlertDialogPrimitive.Root
                      {...(innerScope as Record<string, unknown>)}
                      defaultOpen
                    >
                      <AlertDialogPrimitive.Portal
                        {...(innerScope as Record<string, unknown>)}
                      >
                        <AlertDialogPrimitive.Content
                          {...(innerScope as Record<string, unknown>)}
                          data-testid="inner-alert"
                        >
                          <AlertDialogPrimitive.Title
                            {...(innerScope as Record<string, unknown>)}
                          >
                            Inner Alert
                          </AlertDialogPrimitive.Title>
                          <AlertDialogPrimitive.Description
                            {...(innerScope as Record<string, unknown>)}
                          >
                            Inner Alert Description
                          </AlertDialogPrimitive.Description>
                          <AlertDialogPrimitive.Cancel
                            {...(innerScope as Record<string, unknown>)}
                            data-testid="inner-cancel"
                          >
                            Close Inner Alert
                          </AlertDialogPrimitive.Cancel>
                        </AlertDialogPrimitive.Content>
                      </AlertDialogPrimitive.Portal>
                    </AlertDialogPrimitive.Root>
                  </AlertDialogPrimitive.Content>
                </AlertDialogPrimitive.Portal>
              </AlertDialogPrimitive.Root>
            </DialogPrimitive.Content>
          </DialogPrimitive.Portal>
        </DialogPrimitive.Root>
      );
    }

    const view = render(<NestedHarness />);
    expect(
      document.querySelector('[data-testid="outer-dialog"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-testid="outer-alert"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-testid="inner-alert"]'),
    ).not.toBeNull();

    // Closing inner scoped AlertDialog leaves outer AlertDialog and outer Dialog open.
    fireEvent.click(
      document.querySelector('[data-testid="inner-cancel"]') as HTMLElement,
    );
    expect(document.querySelector('[data-testid="inner-alert"]')).toBeNull();
    expect(
      document.querySelector('[data-testid="outer-alert"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-testid="outer-dialog"]'),
    ).not.toBeNull();

    // Closing outer AlertDialog leaves outer Dialog open and runs React 19 cleanups.
    fireEvent.click(
      document.querySelector('[data-testid="outer-cancel"]') as HTMLElement,
    );
    expect(document.querySelector('[data-testid="outer-alert"]')).toBeNull();
    expect(
      document.querySelector('[data-testid="outer-dialog"]'),
    ).not.toBeNull();
    expect(cleanups).toEqual(["content", "cancel"]);

    view.unmount();
  });

  it("populates __roomPluginRuntime.radixAlertDialog and __bbPluginRuntime.radixAlertDialog", () => {
    type RuntimeHost = typeof globalThis & {
      __roomPluginRuntime?: { radixAlertDialog?: unknown };
      __bbPluginRuntime?: { radixAlertDialog?: unknown };
    };
    const host = globalThis as RuntimeHost;
    const prevRoom = host.__roomPluginRuntime;
    const prevBb = host.__bbPluginRuntime;
    delete host.__roomPluginRuntime;
    delete host.__bbPluginRuntime;
    try {
      installPluginRuntime();
      const installed = globalThis as RuntimeHost;
      expect(installed.__roomPluginRuntime?.radixAlertDialog).toBe(
        AlertDialogPrimitive,
      );
      expect(installed.__bbPluginRuntime?.radixAlertDialog).toBe(
        AlertDialogPrimitive,
      );
    } finally {
      if (prevRoom === undefined) delete host.__roomPluginRuntime;
      else host.__roomPluginRuntime = prevRoom;
      if (prevBb === undefined) delete host.__bbPluginRuntime;
      else host.__bbPluginRuntime = prevBb;
    }
  });
});
