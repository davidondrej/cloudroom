import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { clampTreePx, copyToClipboard, loadTreePx, saveTreePx } from "./monaco.js";

export interface PathEntry {
  path: string;
  kind: "file" | "directory";
}

export interface FileNode {
  path: string;
  name: string;
  kind: "file" | "directory";
  children: FileNode[];
}

const stripSlashes = (p: string): string => p.replace(/^\.?\//, "").replace(/\/+$/, "");

export function createFileTree(entries: readonly PathEntry[]): FileNode[] {
  const root: FileNode = { path: "", name: "", kind: "directory", children: [] };
  const index = new Map<string, FileNode>([["", root]]);

  const ensureDir = (dirPath: string): FileNode => {
    const hit = index.get(dirPath);
    if (hit) return hit;
    const cut = dirPath.lastIndexOf("/");
    const parent = ensureDir(cut === -1 ? "" : dirPath.slice(0, cut));
    const node: FileNode = { path: dirPath, name: dirPath.slice(cut + 1), kind: "directory", children: [] };
    index.set(dirPath, node);
    parent.children.push(node);
    return node;
  };

  for (const item of entries) {
    const clean = stripSlashes(item.path);
    if (!clean) continue;
    if (item.kind === "directory") {
      ensureDir(clean);
      continue;
    }
    if (index.has(clean)) continue;
    const cut = clean.lastIndexOf("/");
    const parent = ensureDir(cut === -1 ? "" : clean.slice(0, cut));
    const leaf: FileNode = { path: clean, name: clean.slice(cut + 1), kind: "file", children: [] };
    index.set(clean, leaf);
    parent.children.push(leaf);
  }

  const sortTree = (branch: FileNode) => {
    branch.children.sort((a, b) =>
      a.kind !== b.kind
        ? a.kind === "directory"
          ? -1
          : 1
        : a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
    );
    for (const child of branch.children) sortTree(child);
  };
  sortTree(root);
  return root.children;
}

export function parentDirs(filePath: string): string[] {
  const parts = stripSlashes(filePath).split("/").slice(0, -1);
  const dirs: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    dirs.push(parts.slice(0, i + 1).join("/"));
  }
  return dirs;
}

export function filterFileTree(
  roots: readonly FileNode[],
  rawQuery: string,
): { nodes: FileNode[]; autoExpand: Set<string> } {
  const term = rawQuery.trim().toLowerCase();
  if (!term) return { nodes: [...roots], autoExpand: new Set() };
  const autoExpand = new Set<string>();

  const prune = (node: FileNode): FileNode | null => {
    if (node.kind === "file") return node.path.toLowerCase().includes(term) ? node : null;
    const kept = node.children.map(prune).filter((n): n is FileNode => n !== null);
    if (kept.length === 0) return null;
    autoExpand.add(node.path);
    return { ...node, children: kept };
  };

  return {
    nodes: roots.map(prune).filter((n): n is FileNode => n !== null),
    autoExpand,
  };
}

interface PopupMenu {
  x: number;
  y: number;
  actions: readonly { label: string; run: () => void }[];
}

function RowMenu({ menu, close }: { menu: PopupMenu | null; close: () => void }) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState({ x: 0, y: 0 });

  useLayoutEffect(() => {
    if (!menu) return;
    const w = boxRef.current?.offsetWidth ?? 0;
    const h = boxRef.current?.offsetHeight ?? 0;
    setCoords({
      x: Math.max(8, Math.min(menu.x, window.innerWidth - w - 8)),
      y: Math.max(8, Math.min(menu.y, window.innerHeight - h - 8)),
    });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    boxRef.current?.querySelector("button")?.focus();
    const onDown = (e: PointerEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const btns = Array.from(boxRef.current?.querySelectorAll("button") ?? []);
      if (btns.length === 0) return;
      const idx = btns.indexOf(document.activeElement as HTMLButtonElement);
      btns[(idx + (e.key === "ArrowDown" ? 1 : -1) + btns.length) % btns.length]?.focus();
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [menu, close]);

  if (!menu) return null;
  return createPortal(
    <div
      ref={boxRef}
      role="menu"
      style={{ left: coords.x, top: coords.y }}
      className="fixed z-50 w-auto rounded-md border bg-popover p-0.5 text-popover-foreground shadow-md outline-none animate-in fade-in-0 zoom-in-95"
    >
      {menu.actions.map((act) => (
        <button
          key={act.label}
          type="button"
          role="menuitem"
          onClick={() => {
            act.run();
            close();
          }}
          className="flex w-full cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-left text-xs whitespace-nowrap text-foreground transition-colors select-none hover:bg-surface-recessed focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none max-md:pointer-coarse:min-h-7 max-md:pointer-coarse:px-2 max-md:pointer-coarse:py-1"
        >
          {act.label}
        </button>
      ))}
    </div>,
    document.body,
  );
}

export interface FileTreeDrawerProps {
  entries: readonly PathEntry[];
  root: string;
  loading: boolean;
  error: string | null;
  truncated: boolean;
  activePath: string;
  background: string | null;
  onSelectFile: (filePath: string) => void;
  onClose: () => void;
}

export function FileTreeDrawer({
  entries,
  root,
  loading,
  error,
  truncated,
  activePath,
  background,
  onSelectFile,
  onClose,
}: FileTreeDrawerProps) {
  const [filter, setFilter] = useState("");
  const [openDirs, setOpenDirs] = useState<ReadonlySet<string>>(new Set());
  const [menu, setMenu] = useState<PopupMenu | null>(null);
  const [panelPx, setPanelPx] = useState(loadTreePx);
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const activeBtnRef = useRef<HTMLButtonElement | null>(null);
  const desiredPx = useRef(panelPx);
  const livePx = useRef(panelPx);
  livePx.current = panelPx;

  useLayoutEffect(() => {
    const parent = drawerRef.current?.parentElement;
    if (!parent) return;
    const sync = () => {
      const clamped = clampTreePx(desiredPx.current, parent.clientHeight);
      if (clamped !== livePx.current) setPanelPx(clamped);
    };
    sync();
    const obs = new ResizeObserver(sync);
    obs.observe(parent);
    return () => obs.disconnect();
  }, []);

  const updateHeight = (next: number) => {
    desiredPx.current = next;
    const avail = drawerRef.current?.parentElement?.clientHeight ?? window.innerHeight;
    setPanelPx(clampTreePx(next, avail));
  };

  const fullTree = useMemo(() => createFileTree(entries), [entries]);
  const { nodes: visibleNodes, autoExpand } = useMemo(() => filterFileTree(fullTree, filter), [fullTree, filter]);
  const expanded = useMemo(
    () => (autoExpand.size === 0 ? openDirs : new Set([...openDirs, ...autoExpand])),
    [openDirs, autoExpand],
  );

  useEffect(() => {
    setOpenDirs((prev) => new Set([...prev, ...parentDirs(activePath)]));
  }, [activePath]);

  useEffect(() => {
    activeBtnRef.current?.scrollIntoView({ block: "nearest" });
  }, [activePath, entries.length]);

  const toggleDir = (dir: string) =>
    setOpenDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dir)) next.delete(dir);
      else next.add(dir);
      return next;
    });

  const showNodeMenu = (e: React.MouseEvent, node: FileNode) => {
    e.preventDefault();
    const abs = !root
      ? node.path
      : root.includes("\\")
        ? `${root}\\${node.path.replace(/\//g, "\\")}`
        : `${root}/${node.path}`;
    setMenu({
      x: e.clientX,
      y: e.clientY,
      actions: [
        { label: "Copy absolute path", run: () => void copyToClipboard(abs, "Absolute path copied") },
        { label: "Copy relative path", run: () => void copyToClipboard(node.path, "Relative path copied") },
        { label: "Copy filename", run: () => void copyToClipboard(node.name, "Filename copied") },
      ],
    });
  };

  const startDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    const originY = e.clientY;
    const originH = livePx.current;
    handle.setPointerCapture(e.pointerId);
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId === e.pointerId) updateHeight(originH + (ev.clientY - originY));
    };
    const onEnd = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onEnd);
      handle.removeEventListener("pointercancel", onEnd);
      if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
      saveTreePx(livePx.current);
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onEnd);
    handle.addEventListener("pointercancel", onEnd);
  };

  const renderNodes = (list: readonly FileNode[], depth: number) =>
    list.map((node) => {
      const isDir = node.kind === "directory";
      const isOpen = isDir && expanded.has(node.path);
      const isCurrent = !isDir && node.path === activePath;
      return (
        <div key={node.path}>
          <button
            type="button"
            ref={isCurrent ? activeBtnRef : undefined}
            onClick={() => (isDir ? toggleDir(node.path) : onSelectFile(node.path))}
            onContextMenu={(e) => showNodeMenu(e, node)}
            title={node.path}
            aria-expanded={isDir ? isOpen : undefined}
            aria-current={isCurrent ? "true" : undefined}
            style={{ paddingLeft: 8 + depth * 12 }}
            className={cn(
              "flex h-6 w-full cursor-pointer items-center gap-1 pr-2 text-left text-sm hover:bg-state-hover",
              isCurrent ? "bg-state-hover font-medium text-file-accent" : "text-foreground",
            )}
          >
            <span className="flex size-3 shrink-0 items-center justify-center text-subtle-foreground">
              {isDir ? (
                <svg viewBox="0 0 24 24" fill="none" className={cn("size-3 transition-transform", isOpen && "rotate-90")} aria-hidden>
                  <path d="M9 6l6 6-6 6" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              ) : null}
            </span>
            <span className="truncate">{node.name}</span>
          </button>
          {isDir && isOpen ? renderNodes(node.children, depth + 1) : null}
        </div>
      );
    });

  return (
    <div
      ref={drawerRef}
      style={{ height: panelPx, ...(background ? { backgroundColor: background } : {}) }}
      className={cn("flex shrink-0 flex-col", !background && "bg-surface-recessed")}
    >
      <div className="flex h-9 shrink-0 items-center gap-1.5 bg-surface-raised px-4">
        <input
          type="text"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.stopPropagation();
            if (filter) setFilter("");
            else onClose();
          }}
          placeholder="Filter files…"
          aria-label="Filter files"
          spellCheck={false}
          className="h-6 min-w-0 flex-1 rounded-sm bg-state-hover px-2 text-sm text-foreground placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
        />
        <button
          type="button"
          onClick={onClose}
          title="Hide files"
          aria-label="Hide files"
          className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
        >
          <svg viewBox="0 0 24 24" fill="none" className="size-3.5" aria-hidden>
            <path d="M18 6L6 18M6 6l12 12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto pb-1">
        {error ? (
          <p className="px-3 py-2 text-sm text-destructive">{error}</p>
        ) : loading ? (
          <p className="px-3 py-2 text-sm text-muted-foreground">Loading files…</p>
        ) : visibleNodes.length === 0 ? (
          <p className="px-3 py-2 text-sm text-muted-foreground">
            {filter.trim() ? `No files match “${filter}”` : "No files"}
          </p>
        ) : (
          renderNodes(visibleNodes, 0)
        )}
        {truncated && !error ? (
          <p className="px-3 py-2 text-sm text-muted-foreground">
            Showing the first {entries.length.toLocaleString()} entries; this project is larger.
          </p>
        ) : null}
      </div>
      <RowMenu menu={menu} close={() => setMenu(null)} />
      <div
        role="separator"
        aria-label="Resize the file tree"
        aria-orientation="horizontal"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
          e.preventDefault();
          updateHeight(livePx.current + (e.key === "ArrowUp" ? -24 : 24));
          saveTreePx(livePx.current);
        }}
        className="relative z-10 h-px shrink-0 cursor-row-resize bg-border transition-colors hover:bg-ring/40 focus-visible:bg-ring focus-visible:outline-none"
      >
        <div
          aria-hidden
          onPointerDown={startDrag}
          className="absolute -top-1.5 left-0 h-3 w-full cursor-row-resize touch-none bg-transparent"
        />
      </div>
    </div>
  );
}
