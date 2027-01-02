// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@cloudroom/plugin-sdk/testing/app";

const app = await loadPluginApp(() => import("./app"));

const source = {
  kind: "thread-storage" as const,
  threadId: "thr_1",
  environmentId: "env_1",
  projectId: null,
};

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  vi.stubGlobal("URL", {
    ...URL,
    createObjectURL: vi.fn(() => "blob:pdf-preview"),
    revokeObjectURL: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PDF file opener", () => {
  it("registers for PDF files", () => {
    expect(app.fileOpeners).toHaveLength(1);
    expect(app.fileOpeners[0]).toMatchObject({
      id: "pdf",
      title: "PDF viewer",
      extensions: ["pdf"],
    });
  });

  it("loads a storage PDF once into a revoked object URL and leaves the viewer unsandboxed", async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response(new Uint8Array([37, 80, 68, 70]), {
        headers: { "content-type": "application/pdf" },
      }),
    );
    const slot = renderSlot(app.fileOpeners[0]!, {
      path: "reports/quarter one.pdf",
      source,
      Original: () => <div>Built-in preview</div>,
      experimental_FileMenu: ({ onDownload }) => (
        <button onClick={onDownload}>Download</button>
      ),
    });

    const frame = await waitFor(() => {
      const element = slot.container.querySelector("iframe");
      expect(element).toBeTruthy();
      return element as HTMLIFrameElement;
    });

    expect(fetch).toHaveBeenCalledWith(
      "/api/v1/threads/thr_1/thread-storage/files/reports/quarter%20one.pdf",
      expect.objectContaining({ credentials: "same-origin" }),
    );
    expect(frame.getAttribute("src")).toBe("blob:pdf-preview");
    expect(frame.getAttribute("title")).toBe("reports/quarter one.pdf");
    expect(frame.hasAttribute("sandbox")).toBe(false);
    expect(URL.createObjectURL).toHaveBeenCalledOnce();
    // Saves the copy already loaded, without a second request (#4074).
    const saved: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
      function (this: HTMLAnchorElement) {
        saved.push(`${this.getAttribute("href")} ${this.download}`);
      },
    );
    fireEvent.click(slot.getByRole("button", { name: "Download" }));
    expect(saved).toEqual(["blob:pdf-preview quarter one.pdf"]);

    fireEvent.load(frame);
    await waitFor(() =>
      expect(
        slot.queryByLabelText("Rendering reports/quarter one.pdf"),
      ).toBeNull(),
    );
    slot.unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:pdf-preview");
  });

  it("rejects a non-PDF response before creating an unsandboxed frame", async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response("<script>parent.pwned = true</script>", {
        headers: { "content-type": "text/html" },
      }),
    );
    const slot = renderSlot(app.fileOpeners[0]!, {
      path: "spoofed.pdf",
      source,
      Original: () => null,
    });

    expect((await slot.findByRole("alert")).textContent).toMatch(
      /response was not a PDF/i,
    );
    expect(slot.container.querySelector("iframe")).toBeNull();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("delegates to Original when no readable route exists", () => {
    const slot = renderSlot(app.fileOpeners[0]!, {
      path: "missing-context.pdf",
      source: {
        kind: "workspace",
        threadId: null,
        environmentId: null,
        projectId: null,
      },
      Original: () => <div>Built-in preview</div>,
    });

    expect(slot.getByText("Built-in preview")).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("retries after an error and handles iframe viewer errors", async () => {
    let urlIndex = 0;
    vi.mocked(URL.createObjectURL).mockImplementation(
      () => `blob:pdf-${++urlIndex}`,
    );
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(
        new Response(new Uint8Array([37, 80, 68, 70]), {
          headers: { "content-type": "application/pdf" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([37, 80, 68, 70]), {
          headers: { "content-type": "application/pdf" },
        }),
      );

    const slot = renderSlot(app.fileOpeners[0]!, {
      path: "retry.pdf",
      source,
      Original: () => null,
    });

    expect((await slot.findByRole("alert")).textContent).toMatch(/status 500/);
    fireEvent.click(slot.getByRole("button", { name: "Retry" }));

    const firstFrame = await waitFor(() => {
      const el = slot.container.querySelector("iframe");
      expect(el).toBeTruthy();
      return el as HTMLIFrameElement;
    });
    expect(firstFrame.getAttribute("src")).toBe("blob:pdf-1");

    fireEvent.error(firstFrame);
    expect((await slot.findByRole("alert")).textContent).toMatch(
      /browser could not open the PDF viewer/i,
    );

    fireEvent.click(slot.getByRole("button", { name: "Retry" }));
    const secondFrame = await waitFor(() => {
      const el = slot.container.querySelector("iframe");
      expect(el).toBeTruthy();
      return el as HTMLIFrameElement;
    });
    expect(secondFrame.getAttribute("src")).toBe("blob:pdf-2");
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:pdf-1");
  });

  it("reloads when experimental_hostId changes and clears revoked URLs across fallback", async () => {
    let urlIndex = 0;
    vi.mocked(URL.createObjectURL).mockImplementation(
      () => `blob:host-${++urlIndex}`,
    );
    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(
        new Response(new Uint8Array([37, 80, 68, 70]), {
          headers: { "content-type": "application/pdf" },
        }),
      ),
    );

    const hostA = {
      kind: "workspace" as const,
      threadId: null,
      environmentId: null,
      projectId: "proj_1",
      experimental_hostId: "host_a",
    };
    const hostB = { ...hostA, experimental_hostId: "host_b" };
    const noTarget = {
      kind: "workspace" as const,
      threadId: null,
      environmentId: null,
      projectId: null,
    };
    const Original = () => <div>Fallback</div>;

    const slot = renderSlot(app.fileOpeners[0]!, {
      path: "spec.pdf",
      source: hostA,
      Original,
    });

    await waitFor(() => {
      expect(slot.container.querySelector("iframe")?.getAttribute("src")).toBe(
        "blob:host-1",
      );
    });

    const Component = app.fileOpeners[0]!.component;
    slot.rerender(
      <Component path="spec.pdf" source={hostB} Original={Original} />,
    );
    await waitFor(() => {
      expect(slot.container.querySelector("iframe")?.getAttribute("src")).toBe(
        "blob:host-2",
      );
    });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:host-1");
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/v1/projects/proj_1/files/content?path=spec.pdf&hostId=host_b",
      expect.objectContaining({ credentials: "same-origin" }),
    );

    slot.rerender(
      <Component path="spec.pdf" source={noTarget} Original={Original} />,
    );
    expect(slot.getByText("Fallback")).toBeTruthy();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:host-2");

    slot.rerender(
      <Component path="spec.pdf" source={hostB} Original={Original} />,
    );
    await waitFor(() => {
      expect(slot.container.querySelector("iframe")?.getAttribute("src")).toBe(
        "blob:host-3",
      );
    });
  });
});
