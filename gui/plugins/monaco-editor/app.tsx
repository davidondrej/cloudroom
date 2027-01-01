import { useCallback, useEffect, useRef, useState } from "react";
import {
  definePluginApp,
  experimental_useCodeTheme,
  useRoomNavigate,
  useRpc,
  type PluginFileOpenerProps,
} from "@cloudroom/plugin-sdk/app";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import type * as Monaco from "monaco-editor";
import type { rpcContract } from "./server.js";
import { FileTreeDrawer, type PathEntry } from "./src/file-tree.js";
import {
  applyEditorTheme,
  canRunCommand,
  CLAIMED_EXTENSIONS,
  clearActiveEditor,
  detectLanguage,
  executeCommand,
  getOverflowContainer,
  loadMonacoRuntime,
  loadWordWrap,
  PALETTE_COMMANDS,
  resolveEditorBg,
  saveWordWrap,
  setActiveEditor,
  syncOverflowTheme,
} from "./src/monaco.js";

type SaveStatus =
  | { state: "clean" | "dirty" | "saving" | "conflict" }
  | { state: "error"; detail: string };

type LoadStatus =
  | { state: "loading" | "ready" }
  | { state: "fallback"; reason: string }
  | { state: "error"; detail: string };

/** Unsaved text of files that left the screen, by machine and path. Opening the file again picks it up. */
const parked = new Map<
  string,
  {
    model: Monaco.editor.ITextModel;
    viewState: Monaco.editor.ICodeEditorViewState | null;
    sha256: string | null;
  }
>();

function scrollToLines(
  ed: Monaco.editor.IStandaloneCodeEditor,
  range: PluginFileOpenerProps["experimental_lineRange"],
) {
  const model = ed.getModel();
  if (!range || !model) return;
  const max = model.getLineCount();
  const start = Math.min(range.startLineNumber, max);
  const end = Math.min(range.endLineNumber, max);
  const sel = { startLineNumber: start, startColumn: 1, endLineNumber: end, endColumn: model.getLineMaxColumn(end) };
  ed.setSelection(sel);
  ed.revealRangeInCenter(sel);
}

function StatusBanner({
  tone,
  message,
  actions,
}: {
  tone: "error" | "warning";
  message: string;
  actions?: readonly { label: string; onClick: () => void }[];
}) {
  return (
    <div
      role="status"
      className={cn(
        "flex shrink-0 items-center gap-2 px-4 py-1.5 text-xs",
        tone === "error" ? "bg-destructive/10 text-destructive" : "bg-surface-recessed text-foreground",
      )}
    >
      <span>{message}</span>
      {actions?.map((a) => (
        <button
          key={a.label}
          type="button"
          onClick={a.onClick}
          className="cursor-pointer rounded-sm font-medium underline underline-offset-2 hover:opacity-80 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
        >
          {a.label}
        </button>
      ))}
    </div>
  );
}

function FileEditorView({ path, source, Original, experimental_lineRange, experimental_FileMenu: FileMenu }: PluginFileOpenerProps) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useRoomNavigate();
  const codeTheme = experimental_useCodeTheme();
  const themeRef = useRef(codeTheme);
  themeRef.current = codeTheme;

  const hostRef = useRef<HTMLDivElement | null>(null);
  const monacoApiRef = useRef<typeof Monaco | null>(null);
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const navRef = useRef({ path, lineRange: experimental_lineRange });
  const digestRef = useRef<string | null>(null);

  // Another file picked in the tree, where it can't get its own tab. Ends when the tab itself changes file.
  const [picked, setPicked] = useState<{ tabPath: string; path: string } | null>(null);
  const currentPath = picked?.tabPath === path ? picked.path : path;
  const setCurrentPath = (next: string) => setPicked({ tabPath: path, path: next });

  const [loadStatus, setLoadStatus] = useState<LoadStatus>({ state: "loading" });
  const [saveStatus, setSaveStatusRaw] = useState<SaveStatus>({ state: "clean" });
  const saveStatusRef = useRef(saveStatus);
  const setSaveStatus = useCallback((next: SaveStatus) => {
    saveStatusRef.current = next;
    setSaveStatusRaw(next);
  }, []);

  const [refreshing, setRefreshing] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmSwitchTo, setConfirmSwitchTo] = useState<string | null>(null);
  const [filesOpen, setFilesOpen] = useState(false);
  const [wrapped, setWrapped] = useState(loadWordWrap);
  const wrappedRef = useRef(wrapped);
  wrappedRef.current = wrapped;

  const [treeState, setTreeState] = useState<{
    entries: readonly PathEntry[];
    root: string;
    truncated: boolean;
    loading: boolean;
    error: string | null;
  }>({ entries: [], root: "", truncated: false, loading: false, error: null });
  const treeLoadedRef = useRef(false);

  const persist = useCallback(
    async (expectedSha256: string | null) => {
      const model = editorRef.current?.getModel();
      if (!model) return;
      // By the time the answer arrives, another file can be on screen.
      const left = () => editorRef.current?.getModel() !== model;
      setSaveStatus({ state: "saving" });
      try {
        const content = model.getValue();
        const res = await rpc.call("write", { path: currentPath, source, content, expectedSha256 });
        if (left()) return;
        if (res.outcome === "conflict") {
          setSaveStatus({ state: "conflict" });
          return;
        }
        digestRef.current = res.sha256;
        setSaveStatus({ state: model.getValue() === content ? "clean" : "dirty" });
      } catch (err) {
        if (left()) return;
        setSaveStatus({ state: "error", detail: err instanceof Error ? err.message : "Save failed" });
      }
    },
    [currentPath, rpc, setSaveStatus, source],
  );

  const saveCurrent = useCallback(async () => {
    if (saveStatusRef.current.state === "saving") return;
    await persist(digestRef.current);
  }, [persist]);
  const saveCurrentRef = useRef(saveCurrent);
  saveCurrentRef.current = saveCurrent;

  const reloadDisk = useCallback(async () => {
    const ed = editorRef.current;
    if (!ed) return;
    setRefreshing(true);
    try {
      const file = await rpc.call("read", { path: currentPath, source });
      if (file.kind !== "text" || editorRef.current !== ed) return;
      digestRef.current = file.sha256;
      ed.setValue(file.content);
      setSaveStatus({ state: "clean" });
    } catch (err) {
      if (editorRef.current !== ed) return;
      setSaveStatus({ state: "error", detail: err instanceof Error ? err.message : "Reload failed" });
    } finally {
      setRefreshing(false);
    }
  }, [currentPath, rpc, setSaveStatus, source]);

  useEffect(() => {
    if (!filesOpen || treeLoadedRef.current) return;
    treeLoadedRef.current = true;
    let aborted = false;
    setTreeState((prev) => ({ ...prev, loading: true, error: null }));
    void rpc
      .call("tree", { source })
      .then((res) => {
        if (!aborted) setTreeState({ entries: res.entries, root: res.root, truncated: res.truncated, loading: false, error: null });
      })
      .catch((err: unknown) => {
        if (aborted) return;
        treeLoadedRef.current = false;
        setTreeState({ entries: [], root: "", truncated: false, loading: false, error: err instanceof Error ? err.message : "Could not list files" });
      });
    return () => {
      aborted = true;
    };
  }, [filesOpen, rpc, source]);

  useEffect(() => {
    let disposed = false;
    let close = () => {};
    setLoadStatus({ state: "loading" });
    setSaveStatus({ state: "clean" });
    setConfirmDiscard(false);
    setConfirmSwitchTo(null);

    void (async () => {
      try {
        const [{ baseUrl }, file] = await Promise.all([
          rpc.call("assets"),
          rpc.call("read", { path: currentPath, source }),
        ]);
        if (disposed) return;
        if (file.kind === "unsupported") {
          setLoadStatus({ state: "fallback", reason: file.reason });
          return;
        }
        const monaco = await loadMonacoRuntime(baseUrl);
        if (disposed || !hostRef.current) return;
        monacoApiRef.current = monaco;

        const key = `${file.hostId}:${file.absolutePath}`;
        const kept = parked.get(key);
        const model = kept?.model ?? monaco.editor.createModel(file.content, detectLanguage(currentPath));
        const unsaved = kept && model.getValue() !== file.content;
        digestRef.current = unsaved ? kept.sha256 : file.sha256;
        if (unsaved) setSaveStatus({ state: kept.sha256 === file.sha256 ? "dirty" : "conflict" });

        const applied = applyEditorTheme(monaco, themeRef.current);
        syncOverflowTheme(applied.base);
        const ed = monaco.editor.create(hostRef.current, {
          model,
          automaticLayout: true,
          lineNumbers: "on",
          theme: applied.name,
          minimap: { enabled: false },
          wordWrap: wrappedRef.current ? "on" : "off",
          scrollBeyondLastLine: false,
          fontSize: 12,
          lineHeight: 20,
          fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--font-mono") || undefined,
          fixedOverflowWidgets: true,
          overflowWidgetsDomNode: getOverflowContainer(),
        });
        editorRef.current = ed;
        parked.delete(key);
        close = () => {
          const viewState = ed.saveViewState();
          clearActiveEditor(ed);
          editorRef.current = null;
          ed.dispose();
          if (saveStatusRef.current.state === "clean") model.dispose();
          else parked.set(key, { model, viewState, sha256: digestRef.current });
        };
        if (kept) ed.restoreViewState(kept.viewState);
        if (currentPath === navRef.current.path) scrollToLines(ed, navRef.current.lineRange);

        const focused = { instance: ed, absolutePath: file.absolutePath, relativePath: file.relativePath };
        setActiveEditor(focused);
        ed.onDidFocusEditorWidget(() => setActiveEditor(focused));
        ed.onDidChangeModelContent(() => {
          if (saveStatusRef.current.state === "clean") setSaveStatus({ state: "dirty" });
        });
        ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void saveCurrentRef.current());
        setLoadStatus({ state: "ready" });
      } catch (err) {
        if (!disposed) {
          setLoadStatus({ state: "error", detail: err instanceof Error ? err.message : "Could not open this file" });
        }
      }
    })();

    return () => {
      disposed = true;
      close();
    };
  }, [currentPath, rpc, setSaveStatus, source]);

  useEffect(() => {
    navRef.current = { path, lineRange: experimental_lineRange };
    if (editorRef.current && currentPath === path) scrollToLines(editorRef.current, experimental_lineRange);
  }, [currentPath, path, experimental_lineRange]);

  useEffect(() => {
    const monaco = monacoApiRef.current;
    if (!monaco) return;
    const applied = applyEditorTheme(monaco, codeTheme);
    editorRef.current?.updateOptions({ theme: applied.name });
    syncOverflowTheme(applied.base);
  }, [codeTheme, loadStatus]);

  useEffect(() => {
    editorRef.current?.updateOptions({ wordWrap: wrapped ? "on" : "off" });
    saveWordWrap(wrapped);
  }, [wrapped]);

  if (loadStatus.state === "fallback") return <Original />;

  const status =
    saveStatus.state === "saving" ? "Saving…"
      : saveStatus.state === "error" || saveStatus.state === "conflict" ? "Could not save. Unsaved changes"
      : saveStatus.state === "dirty" ? "Unsaved changes"
      : null;

  /** Each file gets its own tab, so a tab always names the file it shows. */
  const openInOwnTab = (next: string) => {
    const target =
      source.kind === "workspace" && source.environmentId
        ? { kind: source.kind, environmentId: source.environmentId, path: next }
        : source.kind === "thread-storage" && source.threadId
          ? { kind: source.kind, threadId: source.threadId, path: next }
          : null;
    return target !== null && navigate.experimental_openFilePreview({ target, location: null });
  };

  const banner =
    loadStatus.state === "error" ? (
      <StatusBanner tone="error" message={loadStatus.detail} />
    ) : saveStatus.state === "conflict" ? (
      <StatusBanner
        tone="error"
        message="This file changed on disk since you opened it."
        actions={[
          { label: "Reload", onClick: () => void reloadDisk() },
          { label: "Overwrite", onClick: () => void persist(null) },
        ]}
      />
    ) : confirmSwitchTo ? (
      <StatusBanner
        tone="warning"
        message={`Open ${confirmSwitchTo.split("/").at(-1)} and discard your unsaved changes?`}
        actions={[
          {
            label: "Discard and open",
            onClick: () => {
              setSaveStatus({ state: "clean" });
              setCurrentPath(confirmSwitchTo);
            },
          },
          { label: "Cancel", onClick: () => setConfirmSwitchTo(null) },
        ]}
      />
    ) : confirmDiscard ? (
      <StatusBanner
        tone="warning"
        message="Reload from disk and discard your unsaved changes?"
        actions={[
          {
            label: "Discard",
            onClick: () => {
              setConfirmDiscard(false);
              void reloadDisk();
            },
          },
          { label: "Cancel", onClick: () => setConfirmDiscard(false) },
        ]}
      />
    ) : saveStatus.state === "error" ? (
      <StatusBanner tone="error" message={saveStatus.detail} />
    ) : currentPath !== path ? (
      <StatusBanner
        tone="warning"
        message={`Showing ${currentPath}`}
        actions={[{ label: `Back to ${path.split("/").at(-1)}`, onClick: () => setCurrentPath(path) }]}
      />
    ) : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {filesOpen ? (
        <FileTreeDrawer
          entries={treeState.entries}
          root={treeState.root}
          loading={treeState.loading}
          error={treeState.error}
          truncated={treeState.truncated}
          activePath={currentPath}
          background={resolveEditorBg(codeTheme.theme)}
          onClose={() => setFilesOpen(false)}
          onSelectFile={(next) => {
            if (next === currentPath || openInOwnTab(next)) return;
            if (saveStatusRef.current.state === "dirty") setConfirmSwitchTo(next);
            else setCurrentPath(next);
          }}
        />
      ) : null}
      {FileMenu ? (
        <FileMenu
          status={status}
          items={[
            { id: "wrap", label: "Wrap lines", icon: "TextWrap", checked: wrapped, onSelect: () => setWrapped((w) => !w) },
            { id: "files", label: "Show files", icon: "Folder", checked: filesOpen, onSelect: () => setFilesOpen((o) => !o) },
            {
              id: "reload",
              label: "Reload from disk",
              icon: "RotateCcw",
              disabled: refreshing,
              onSelect: () => {
                if (["dirty", "error"].includes(saveStatusRef.current.state)) setConfirmDiscard(true);
                else void reloadDisk();
              },
            },
          ]}
        />
      ) : null}
      {banner}
      <div ref={hostRef} className="min-h-0 flex-1" />
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.fileOpener({
    id: "monaco",
    title: "File Editor",
    extensions: CLAIMED_EXTENSIONS,
    component: FileEditorView,
  });

  for (const cmd of PALETTE_COMMANDS) {
    app.commands.register({
      id: cmd.id,
      title: cmd.title,
      isAvailable: () => canRunCommand(cmd),
      run: () => executeCommand(cmd),
    });
  }
});
