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
          if (["dirty", "error"].includes(saveStatusRef.current.state)) setConfirmDiscard(true);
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
