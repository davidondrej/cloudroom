import { useEffect, useState } from "react";
import {
  definePluginApp,
  type PluginFileOpenerProps,
} from "@cloudroom/plugin-sdk/app";
import { loadPdfBlob, resolvePdfReadTarget } from "./pdf-source.js";

type LoadState =
  | { key: string; url: string; rendered: boolean }
  | { key: string; error: string };

function PdfStatus({
  label,
  path,
  overlay,
}: {
  label: "Loading" | "Rendering";
  path: string;
  overlay?: boolean;
}) {
  return (
    <div
      className={`${overlay ? "absolute inset-0 z-10 bg-background" : "h-full min-h-0"} flex items-center justify-center gap-2 text-sm text-muted-foreground`}
      role="status"
      aria-label={`${label} ${path}`}
    >
      <span className="size-4 animate-spin rounded-full border-2 border-border border-t-foreground" />
      {label} PDF…
    </div>
  );
}

function PdfFileOpener({ path, source, Original }: PluginFileOpenerProps) {
  const [attempt, setAttempt] = useState(0);
  const [doc, setDoc] = useState<LoadState | null>(null);

  const target = resolvePdfReadTarget(path, source);
  const kind = target?.kind ?? null;
  const url = target?.url ?? null;
  const requestKey = kind && url ? `${attempt}:${kind}:${url}` : null;

  useEffect(() => {
    if (!kind || !url || !requestKey) return;
    const abort = new AbortController();
    let active = true;
    let objectUrl: string | null = null;

    void (async () => {
      try {
        const blob = await loadPdfBlob({ kind, url }, abort.signal);
        if (!active) return;
        objectUrl = URL.createObjectURL(blob);
        setDoc({ key: requestKey, url: objectUrl, rendered: false });
      } catch (err) {
        if (!active) return;
        setDoc({
          key: requestKey,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();

    return () => {
      active = false;
      abort.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setDoc((prev) => (prev?.key === requestKey ? null : prev));
    };
  }, [kind, requestKey, url]);

  if (!requestKey) return <Original />;

  const current = doc?.key === requestKey ? doc : null;
  const fileName = path.split(/[\\/]/).at(-1) ?? path;
  if (!current) return <PdfStatus label="Loading" path={path} />;

  if ("error" in current) {
    return (
      <div className="flex h-full min-h-0 items-center justify-center p-6">
        <div className="max-w-md space-y-3 text-center" role="alert">
          <p className="text-sm text-destructive">
            Failed to load PDF: {current.error}
          </p>
          <button
            type="button"
            className="inline-flex h-8 items-center justify-center rounded-md border border-border bg-background px-3 text-sm font-medium text-foreground hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={() => setAttempt((n) => n + 1)}
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden bg-background">
      {!current.rendered && <PdfStatus label="Rendering" path={path} overlay />}
      {/* Saves the loaded copy. From a phone or another browser it's the only way to get the file out (#4074). */}
      <div className="relative z-20 flex h-9 shrink-0 items-center gap-2 border-b border-border bg-background px-3">
        <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
          {fileName}
        </span>
        <a
          href={current.url}
          download={fileName}
          className="inline-flex h-7 shrink-0 items-center rounded-md px-2 text-sm font-medium text-foreground hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          Download
        </a>
      </div>
      <iframe
        src={current.url}
        title={path}
        className="block min-h-0 w-full flex-1 border-0"
        onLoad={() =>
          setDoc((prev) =>
            prev?.key === requestKey && "url" in prev
              ? { ...prev, rendered: true }
              : prev,
          )
        }
        onErrorCapture={() =>
          setDoc((prev) =>
            prev?.key === requestKey
              ? {
                  key: requestKey,
                  error: "The browser could not open the PDF viewer.",
                }
              : prev,
          )
        }
      />
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.fileOpener({
    id: "pdf",
    title: "PDF viewer",
    extensions: ["pdf"],
    component: PdfFileOpener,
  });
});
