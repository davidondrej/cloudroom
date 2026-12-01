import { useCallback, useEffect, useRef, useState } from "react";
import {
  definePluginApp,
  experimental_useCodeTheme,
  useRpc,
  type PluginFileOpenerProps,
} from "@cloudroom/plugin-sdk/app";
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
import { EditorToolbar, StatusBanner, type SaveIndicator } from "./src/toolbar.js";

type SaveStatus =
  | { state: "clean" | "dirty" | "saving" | "conflict" }
  | { state: "error"; detail: string };

type LoadStatus =
  | { state: "loading" | "ready" }
  | { state: "fallback"; reason: string }
  | { state: "error"; detail: string };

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

function FileEditorView({ path, source, Original, experimental_lineRange }: PluginFileOpenerProps) {
  const rpc = useRpc<typeof rpcContract>();
  const codeTheme = experimental_useCodeTheme();
  const themeRef = useRef(codeTheme);
  themeRef.current = codeTheme;

  const hostRef = useRef<HTMLDivElement | null>(null);
  const monacoApiRef = useRef<typeof Monaco | null>(null);
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const navRef = useRef({ path, lineRange: experimental_lineRange });
  const digestRef = useRef<string | null>(null);

  const [currentPath, setCurrentPath] = useState(path);
  useEffect(() => setCurrentPath(path), [path]);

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
      const ed = editorRef.current;
      if (!ed) return;
      setSaveStatus({ state: "saving" });
      try {
        const res = await rpc.call("write", {
          path: currentPath,
          source,
          content: ed.getValue(),
          expectedSha256,
        });
        if (res.outcome === "conflict") {
          setSaveStatus({ state: "conflict" });
          return;
        }
        digestRef.current = res.sha256;
        setSaveStatus({ state: "clean" });
      } catch (err) {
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
      if (file.kind !== "text") return;
      digestRef.current = file.sha256;
      ed.setValue(file.content);
      setSaveStatus({ state: "clean" });
    } catch (err) {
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
    setLoadStatus({ state: "loading" });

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
        digestRef.current = file.sha256;

        const applied = applyEditorTheme(monaco, themeRef.current);
        syncOverflowTheme(applied.base);
        const ed = monaco.editor.create(hostRef.current, {
          value: file.content,
          language: detectLanguage(currentPath),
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
      if (editorRef.current) clearActiveEditor(editorRef.current);
      editorRef.current?.getModel()?.dispose();
      editorRef.current?.dispose();
      editorRef.current = null;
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

  const indicator: SaveIndicator =
    loadStatus.state === "error" || saveStatus.state === "error" || saveStatus.state === "conflict"
      ? "error"
      : saveStatus.state === "saving"
        ? "saving"
        : saveStatus.state === "dirty"
          ? "dirty"
          : "clean";

  const banner =
    loadStatus.state === "error" ? (
      <StatusBanner tone="error" message={loadStatus.detail} />
    ) : saveStatus.state === "conflict" ? (
      <StatusBanner
        tone="error"
        message="This file changed on disk since you opened it."
        actions={[
          { label: "Reload", onClick: () => void reloadDisk() },
          {
            label: "Overwrite",
            onClick: () => {
              digestRef.current = null;
              void persist(null);
            },
          },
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
              const target = confirmSwitchTo;
              setConfirmSwitchTo(null);
              setCurrentPath(target);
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
            if (next === currentPath) return;
            if (saveStatusRef.current.state === "dirty") setConfirmSwitchTo(next);
            else setCurrentPath(next);
          }}
        />
      ) : null}
      <EditorToolbar
        path={currentPath}
        indicator={indicator}
        refreshing={refreshing}
        wrapped={wrapped}
        filesOpen={filesOpen}
        onRefresh={() => {
          if (saveStatusRef.current.state === "dirty") setConfirmDiscard(true);
          else void reloadDisk();
        }}
        onToggleWrap={() => setWrapped((w) => !w)}
        onToggleFiles={() => setFilesOpen((o) => !o)}
      />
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
