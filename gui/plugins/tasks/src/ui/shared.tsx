import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { useRoomNavigate, useRealtime, useRpc } from "@cloudroom/plugin-sdk/app";
import type { FullTasksRpcContract, TaskPriority, TaskStatus, TaskThreadLiveStatus } from "../contract.js";

export const TASKS_PANEL_PATH = "tasks";
export type ViewMode = "list" | "board";

export type TasksRoute =
  | { kind: "all" }
  | { kind: "active" }
  | { kind: "manage" }
  | { kind: "project"; projectId: string; view: ViewMode | null }
  | { kind: "task"; taskKey: string };

export function parseTasksRoute(raw: string): TasksRoute {
  const decoded = raw
    .split("/")
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    })
    .join("/");
  const qIdx = decoded.indexOf("?");
  const path = qIdx >= 0 ? decoded.slice(0, qIdx) : decoded;
  const query = qIdx >= 0 ? decoded.slice(qIdx + 1) : "";
  const segs = path.split("/").filter(Boolean);
  const head = segs[0];
  if (!head || head === "all") return { kind: "all" };
  if (head === "active") return { kind: "active" };
  if (head === "manage") return { kind: "manage" };
  if (head === "task") return segs[1] ? { kind: "task", taskKey: segs[1] } : { kind: "all" };
  const v = new URLSearchParams(query).get("view");
  return { kind: "project", projectId: head, view: v === "board" || v === "list" ? v : null };
}

export function routeToSubPath(route: TasksRoute): string {
  switch (route.kind) {
    case "all":
      return "all";
    case "active":
      return "active";
    case "manage":
      return "manage";
    case "task":
      return `task/${route.taskKey}`;
    case "project":
      return route.view ? `${route.projectId}?view=${route.view}` : route.projectId;
  }
}

export function useTasksNav() {
  const nav = useRoomNavigate();
  return useMemo(
    () => ({
      go(route: TasksRoute, opts?: { replace?: boolean }) {
        nav.toPluginPanel(TASKS_PANEL_PATH, {
          subPath: routeToSubPath(route),
          ...(opts?.replace ? { replace: true } : {}),
        });
      },
      openThread: (threadId: string) => nav.toThread(threadId),
      openUrl: (url: string) => nav.openUrl(url),
    }),
    [nav],
  );
}

export function useTasksRpc() {
  return useRpc<FullTasksRpcContract>();
}

interface RefreshVersions {
  tasks: number;
  projects: number;
  comments: number;
  threads: number;
  bump: (channel?: "tasks" | "projects" | "comments" | "threads") => void;
}

const RefreshCtx = createContext<RefreshVersions>({
  tasks: 0,
  projects: 0,
  comments: 0,
  threads: 0,
  bump: () => {},
});

export function TasksRealtimeProvider({ children }: { children: ReactNode }) {
  const [versions, setVersions] = useState({ tasks: 0, projects: 0, comments: 0, threads: 0 });
  const bump = useCallback((channel?: "tasks" | "projects" | "comments" | "threads") => {
    setVersions((v) =>
      channel
        ? { ...v, [channel]: v[channel] + 1 }
        : { tasks: v.tasks + 1, projects: v.projects + 1, comments: v.comments + 1, threads: v.threads + 1 },
    );
  }, []);

  useRealtime("tasks:changed", () => bump("tasks"));
  useRealtime("projects:changed", () => bump("projects"));
  useRealtime("comments:changed", () => bump("comments"));
  useRealtime("threads:changed", () => bump("threads"));

  const value = useMemo(() => ({ ...versions, bump }), [versions, bump]);
  return <RefreshCtx.Provider value={value}>{children}</RefreshCtx.Provider>;
}

export function useTasksRefresh() {
  return useContext(RefreshCtx);
}

export function useAsyncData<T>(loader: () => Promise<T>, deps: readonly unknown[]) {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);

  const reload = useCallback(() => {
    const id = ++seq.current;
    setLoading(true);
    loader().then(
      (res) => {
        if (id !== seq.current) return;
        setData(res);
        setError(null);
        setLoading(false);
      },
      (err) => {
        if (id !== seq.current) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => {
    reload();
  }, [reload]);

  return { data, error, loading, reload };
}

const COLOR_MAP: Record<string, string> = {
  gray: "bg-muted-foreground",
  blue: "bg-blue-500",
  green: "bg-emerald-500",
  amber: "bg-amber-500",
  red: "bg-red-500",
  purple: "bg-purple-500",
  pink: "bg-pink-500",
  teal: "bg-teal-500",
};

export function ColorDot({ color, className = "size-2" }: { color: string; className?: string }) {
  const cls = COLOR_MAP[color] ?? "bg-muted-foreground";
  return <span className={`inline-block shrink-0 rounded-full ${cls} ${className}`} aria-hidden />;
}

const STATUS_META: Record<TaskStatus, { icon: IconName; cls: string }> = {
  backlog: { icon: "Circle", cls: "text-muted-foreground" },
  todo: { icon: "Circle", cls: "text-foreground" },
  in_progress: { icon: "Clock", cls: "text-amber-500" },
  in_review: { icon: "Eye", cls: "text-blue-500" },
  done: { icon: "CheckCircle", cls: "text-emerald-500" },
  canceled: { icon: "XCircle", cls: "text-muted-foreground/60" },
};

export function StatusIcon({ status, className = "size-3.5" }: { status: TaskStatus; className?: string }) {
  const m = STATUS_META[status];
  return <Icon name={m.icon} className={`shrink-0 ${m.cls} ${className}`} />;
}

const PRIORITY_CLS: Record<TaskPriority, string> = {
  urgent: "text-red-500",
  high: "text-amber-500",
  medium: "text-blue-500",
  low: "text-muted-foreground",
  none: "text-muted-foreground/40",
};

export function PriorityIcon({ priority, className = "size-3.5" }: { priority: TaskPriority; className?: string }) {
  const icon: IconName = priority === "urgent" ? "AlertCircle" : priority === "none" ? "Minus" : "Flag";
  return <Icon name={icon} className={`shrink-0 ${PRIORITY_CLS[priority]} ${className}`} />;
}

export function LiveThreadDot({ status }: { status: TaskThreadLiveStatus }) {
  const cls =
    status === "working" || status === "starting"
      ? "bg-amber-500 animate-pulse"
      : status === "failed"
        ? "bg-red-500"
        : status === "completed"
          ? "bg-emerald-500"
          : "bg-muted-foreground/60";
  return <span className={`inline-block size-2 shrink-0 rounded-full ${cls}`} title={status} />;
}

export function formatRelativeTime(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  return iso.slice(0, 10);
}

export function ConfirmBar({
  message,
  confirmLabel = "Confirm",
  onConfirm,
  onCancel,
  busy = false,
}: {
  message: string;
  confirmLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs">
      <span className="text-foreground">{message}</span>
      <div className="flex items-center gap-1.5">
        <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" variant="destructive" disabled={busy} onClick={onConfirm}>
          {confirmLabel}
        </Button>
      </div>
    </div>
  );
}
