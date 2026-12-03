import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPdfBlob, resolvePdfReadTarget } from "./pdf-source.js";

const ids = {
  threadId: "thr_1",
  environmentId: "env_1",
  projectId: "proj_1",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resolvePdfReadTarget", () => {
  it.each([
    {
      source: { kind: "workspace" as const, ...ids },
      path: "docs/a report.pdf",
      expected: "/api/v1/threads/thr_1/worktree/files/docs/a%20report.pdf",
      kind: "raw",
    },
    {
      source: { kind: "host" as const, ...ids },
      path: "/tmp/a report.pdf",
      expected:
        "/api/v1/threads/thr_1/host-files/content?path=%2Ftmp%2Fa+report.pdf",
      kind: "raw",
    },
    {
      source: { kind: "thread-storage" as const, ...ids },
      path: "exports/a report.pdf",
      expected:
        "/api/v1/threads/thr_1/thread-storage/files/exports/a%20report.pdf",
      kind: "raw",
    },
  ])("uses the raw $source.kind route", ({ source, path, expected, kind }) => {
    expect(resolvePdfReadTarget(path, source)).toEqual({ kind, url: expected });
  });

  it("uses the workspace JSON route when no thread owns the environment", () => {
    expect(
      resolvePdfReadTarget("docs/handbook.pdf", {
        kind: "workspace",
        threadId: null,
        environmentId: "env_1",
        projectId: null,
      }),
    ).toEqual({
      kind: "workspace-json",
      url: "/api/v1/environments/env_1/diff/file?target=uncommitted&path=docs%2Fhandbook.pdf&side=new",
    });
  });

  it("uses the project content route for a project-backed compose preview", () => {
    expect(
      resolvePdfReadTarget("docs/handbook.pdf", {
        kind: "workspace",
        threadId: null,
        environmentId: null,
        projectId: "proj_1",
        experimental_hostId: "host_remote",
      }),
    ).toEqual({
      kind: "raw",
      url: "/api/v1/projects/proj_1/files/content?path=docs%2Fhandbook.pdf&hostId=host_remote",
    });
  });

  it("omits hostId when absent and returns null for incomplete sources", () => {
    expect(
      resolvePdfReadTarget("docs/handbook.pdf", {
        kind: "workspace",
        threadId: null,
        environmentId: null,
        projectId: "proj_1",
      }),
    ).toEqual({
      kind: "raw",
      url: "/api/v1/projects/proj_1/files/content?path=docs%2Fhandbook.pdf",
    });

    expect(
      resolvePdfReadTarget("docs/handbook.pdf", {
        kind: "workspace",
        threadId: null,
        environmentId: null,
        projectId: null,
      }),
    ).toBeNull();
    expect(
      resolvePdfReadTarget("/tmp/a.pdf", {
        kind: "host",
        threadId: null,
        environmentId: "env_1",
        projectId: "proj_1",
      }),
    ).toBeNull();
    expect(
      resolvePdfReadTarget("a.pdf", {
        kind: "thread-storage",
        threadId: null,
        environmentId: "env_1",
        projectId: "proj_1",
      }),
    ).toBeNull();
  });
});

describe("loadPdfBlob", () => {
  it("decodes the environment JSON route into a PDF-typed blob", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            content: "JVBERg==",
            contentEncoding: "base64",
            mimeType: "application/pdf",
          }),
          { headers: { "content-type": "application/json" } },
        ),
      ),
    );

    const blob = await loadPdfBlob(
      { kind: "workspace-json", url: "/environment-file" },
      new AbortController().signal,
    );

    expect(blob.type).toBe("application/pdf");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(
      new Uint8Array([37, 80, 68, 70]),
    );
  });

  it("encodes utf8 workspace JSON content and accepts parameterized PDF MIME", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            content: "%PDF-1.4\r\n",
            contentEncoding: "utf8",
            mimeType: "Application/PDF; charset=binary",
          }),
          { headers: { "content-type": "application/json" } },
        ),
      ),
    );

    const blob = await loadPdfBlob(
      { kind: "workspace-json", url: "/environment-file" },
      new AbortController().signal,
    );

    expect(blob.type).toBe("application/pdf");
    expect(await blob.text()).toBe("%PDF-1.4\r\n");
  });

  it("rejects HTTP errors, invalid workspace JSON, and non-PDF MIME types", async () => {
    const signal = new AbortController().signal;

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(null, { status: 404 })),
    );
    await expect(
      loadPdfBlob({ kind: "raw", url: "/missing.pdf" }, signal),
    ).rejects.toThrow("PDF request failed with status 404.");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            content: 123,
            contentEncoding: "base64",
            mimeType: "application/pdf",
          }),
        ),
      ),
    );
    await expect(
      loadPdfBlob({ kind: "workspace-json", url: "/bad-json" }, signal),
    ).rejects.toThrow("The workspace returned an invalid file response.");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            content: "<svg/>",
            contentEncoding: "utf8",
            mimeType: "image/svg+xml",
          }),
        ),
      ),
    );
    await expect(
      loadPdfBlob({ kind: "workspace-json", url: "/svg-json" }, signal),
    ).rejects.toThrow("The file response was not a PDF.");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("<script>alert(1)</script>", {
          headers: { "content-type": "application/pdf;, text/html" },
        }),
      ),
    );
    await expect(
      loadPdfBlob({ kind: "raw", url: "/smuggled.pdf" }, signal),
    ).rejects.toThrow("The file response was not a PDF.");
  });

  it("normalizes raw PDF blobs to application/pdf", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(new Uint8Array([37, 80, 68, 70]), {
          headers: { "content-type": "Application/PDF; charset=binary" },
        }),
      ),
    );

    const blob = await loadPdfBlob(
      { kind: "raw", url: "/doc.pdf" },
      new AbortController().signal,
    );

    expect(blob.type).toBe("application/pdf");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(
      new Uint8Array([37, 80, 68, 70]),
    );
  });
});
