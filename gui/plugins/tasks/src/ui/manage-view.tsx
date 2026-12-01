import { useState } from "react";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import {
  COLOR_SWATCHES,
  PRESET_ENV_KINDS,
  PRESET_PERMISSIONS,
  PRESET_REASONING,
  PRIORITY_LABEL,
  STATUS_LABEL,
  TASK_PRIORITIES,
  TASK_STATUSES,
  type Folder,
  type Preset,
  type PresetEnvironmentKind,
  type PresetPermissionMode,
  type PresetReasoningLevel,
  type Project,
  type RoomProjectOption,
  type TaskPriority,
  type TaskStatus,
} from "../contract.js";
import { ColorDot, ConfirmBar, useAsyncData, useTasksNav, useTasksRefresh, useTasksRpc } from "./shared.js";

export function NewTaskModal({
  projects,
  defaultProjectId,
  onClose,
}: {
  projects: readonly Project[];
  defaultProjectId?: string;
  onClose: () => void;
}) {
  const rpc = useTasksRpc();
  const nav = useTasksNav();
  const refresh = useTasksRefresh();

  const [projectId, setProjectId] = useState(defaultProjectId ?? projects[0]?.id ?? "");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState<TaskStatus>("todo");
  const [priority, setPriority] = useState<TaskPriority>("none");
  const [dueDate, setDueDate] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!projectId || !title.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await rpc.call("createTask", {
        projectId,
        title: title.trim(),
        description,
        status,
        priority,
        dueDate: dueDate || null,
      });
      if (!res.ok) {
        setError(res.error.message);
      } else {
        refresh.bump("tasks");
        onClose();
        nav.go({ kind: "task", taskKey: res.task.key });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        className="w-full max-w-md space-y-3 rounded-lg border border-border bg-card p-4 text-xs shadow-lg"
      >
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-foreground">New task</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="text-muted-foreground hover:text-foreground">
            <Icon name="X" className="size-4" />
          </button>
        </div>

        {error ? <div className="rounded bg-destructive/10 px-2 py-1 text-destructive">{error}</div> : null}

        <select
          aria-label="Project"
          value={projectId}
          onChange={(e) => setProjectId(e.target.value)}
          className="w-full rounded-md border border-border bg-background px-2.5 py-1.5"
        >
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.prefix} · {p.name}
            </option>
          ))}
        </select>

        <input
          autoFocus
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Task title"
          className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
        />

        <textarea
          rows={3}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Description (optional Markdown)"
          className="w-full rounded-md border border-border bg-background px-2.5 py-1.5"
        />

        <div className="grid grid-cols-3 gap-2">
          <select value={status} onChange={(e) => setStatus(e.target.value as TaskStatus)} className="rounded border border-border bg-background px-2 py-1">
            {TASK_STATUSES.map((s) => (
              <option key={s} value={s}>
                {STATUS_LABEL[s]}
              </option>
            ))}
          </select>
          <select value={priority} onChange={(e) => setPriority(e.target.value as TaskPriority)} className="rounded border border-border bg-background px-2 py-1">
            {TASK_PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {PRIORITY_LABEL[p]}
              </option>
            ))}
          </select>
          <input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} className="rounded border border-border bg-background px-2 py-1" />
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={busy || !projectId || !title.trim()}>
            {busy ? "Creating…" : "Create task"}
          </Button>
        </div>
      </form>
    </div>
  );
}

export function ManageView({
  folders,
  projects,
  presets,
}: {
  folders: readonly Folder[];
  projects: readonly Project[];
  presets: readonly Preset[];
}) {
  const rpc = useTasksRpc();
  const refresh = useTasksRefresh();
  const [error, setError] = useState<string | null>(null);

  const roomProjectsQuery = useAsyncData(
    async () => (await rpc.call("listRoomProjects", null)).roomProjects,
    [rpc],
  );
  const machinesQuery = useAsyncData(
    async () => (await rpc.call("listMachines", {})).machines,
    [rpc],
  );

  // Project creation form
  const [projName, setProjName] = useState("");
  const [projPrefix, setProjPrefix] = useState("");
  const [projColor, setProjColor] = useState<string>("blue");
  const [projFolderId, setProjFolderId] = useState("");
  const [projLinkedId, setProjLinkedId] = useState("");
  const [confirmDeleteProjId, setConfirmDeleteProjId] = useState<string | null>(null);

  // Folder creation form
  const [folderName, setFolderName] = useState("");

  // Preset creation form
  const [presetName, setPresetName] = useState("");
  const [providerId, setProviderId] = useState("claude-code");
  const [modelId, setModelId] = useState("sonnet");
  const [reasoning, setReasoning] = useState<PresetReasoningLevel>("medium");
  const [permission, setPermission] = useState<PresetPermissionMode>("accept-edits");
  const [envKind, setEnvKind] = useState<PresetEnvironmentKind>("project-default");
  const [baseBranch, setBaseBranch] = useState("");
  const [machineId, setMachineId] = useState("");
  const [instructions, setInstructions] = useState("");

  const createProject = async () => {
    if (!projName.trim() || !projPrefix.trim()) return;
    setError(null);
    try {
      await rpc.call("createProject", {
        name: projName.trim(),
        prefix: projPrefix.trim().toUpperCase(),
        color: projColor,
        folderId: projFolderId || null,
        linkedRoomProjectId: projLinkedId || null,
      });
      setProjName("");
      setProjPrefix("");
      refresh.bump("projects");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const deleteProject = async (id: string) => {
    setError(null);
    const res = await rpc.call("deleteProject", { projectId: id, force: true });
    if (!res.ok) setError(res.error.message);
    else {
      setConfirmDeleteProjId(null);
      refresh.bump();
    }
  };

  const createFolder = async () => {
    if (!folderName.trim()) return;
    setError(null);
    try {
      await rpc.call("createFolder", { name: folderName.trim() });
      setFolderName("");
      refresh.bump("projects");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const createPreset = async () => {
    if (!presetName.trim() || !providerId.trim() || !modelId.trim()) return;
    setError(null);
    try {
      await rpc.call("createPreset", {
        name: presetName.trim(),
        providerId: providerId.trim(),
        modelId: modelId.trim(),
        reasoningLevel: reasoning,
        permissionMode: permission,
        environmentKind: envKind,
        baseBranch: envKind === "new-worktree" && baseBranch.trim() ? baseBranch.trim() : null,
        machineId: envKind === "new-worktree" && machineId ? machineId : null,
        instructions,
      });
      setPresetName("");
      setInstructions("");
      refresh.bump("projects");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="h-full space-y-6 overflow-y-auto p-5 text-xs">
      <div>
        <h1 className="text-base font-semibold text-foreground">Manage Tasks Workspace</h1>
        <p className="text-muted-foreground">Configure projects, folders, and agent delegation presets.</p>
      </div>

      {error ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">{error}</div>
      ) : null}

      <section className="space-y-3 rounded-lg border border-border bg-card p-4">
        <h2 className="text-sm font-semibold">Projects ({projects.length})</h2>
        <div className="space-y-1.5">
          {projects.map((p) => (
            <div key={p.id} className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 rounded border border-border px-2.5 py-1.5">
                <div className="flex items-center gap-2 min-w-0">
                  <ColorDot color={p.color} />
                  <span className="font-mono font-medium">{p.prefix}</span>
                  <span className="truncate text-foreground">{p.name}</span>
                  {p.linkedRoomProjectId ? (
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      Linked
                    </span>
                  ) : null}
                </div>
                <Button size="sm" variant="ghost" onClick={() => setConfirmDeleteProjId(p.id)}>
                  Delete
                </Button>
              </div>
              {confirmDeleteProjId === p.id ? (
                <ConfirmBar
                  message={`Delete project "${p.name}" and all its tasks?`}
                  confirmLabel="Delete project"
                  onConfirm={() => void deleteProject(p.id)}
                  onCancel={() => setConfirmDeleteProjId(null)}
                />
              ) : null}
            </div>
          ))}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void createProject();
          }}
          className="grid grid-cols-1 gap-2 pt-2 sm:grid-cols-6"
        >
          <input
            value={projName}
            onChange={(e) => setProjName(e.target.value)}
            placeholder="Project name"
            className="rounded border border-border bg-background px-2 py-1 sm:col-span-2"
          />
          <input
            value={projPrefix}
            onChange={(e) => setProjPrefix(e.target.value.toUpperCase())}
            placeholder="PREFIX"
            maxLength={10}
            className="rounded border border-border bg-background px-2 py-1 font-mono"
          />
          <select value={projColor} onChange={(e) => setProjColor(e.target.value)} className="rounded border border-border bg-background px-2 py-1">
            {COLOR_SWATCHES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <select value={projLinkedId} onChange={(e) => setProjLinkedId(e.target.value)} className="rounded border border-border bg-background px-2 py-1">
            <option value="">No repo link</option>
            {(roomProjectsQuery.data ?? []).map((bp: RoomProjectOption) => (
              <option key={bp.id} value={bp.id}>
                {bp.name}
              </option>
            ))}
          </select>
          <select value={projFolderId} onChange={(e) => setProjFolderId(e.target.value)} className="rounded border border-border bg-background px-2 py-1">
            <option value="">Top level</option>
            {folders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
          <Button type="submit" size="sm" disabled={!projName.trim() || !projPrefix.trim()}>
            Add project
          </Button>
        </form>
      </section>

      <section className="space-y-3 rounded-lg border border-border bg-card p-4">
        <h2 className="text-sm font-semibold">Folders ({folders.length})</h2>
        <div className="space-y-1">
          {folders.map((f) => (
            <div key={f.id} className="flex items-center justify-between rounded border border-border px-2.5 py-1.5">
              <span>{f.name}</span>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void rpc.call("deleteFolder", { folderId: f.id }).then(() => refresh.bump("projects"))}
              >
                Delete
              </Button>
            </div>
          ))}
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void createFolder();
          }}
          className="flex gap-2"
        >
          <input
            value={folderName}
            onChange={(e) => setFolderName(e.target.value)}
            placeholder="New folder name…"
            className="flex-1 rounded border border-border bg-background px-2 py-1"
          />
          <Button type="submit" size="sm" disabled={!folderName.trim()}>
            Add folder
          </Button>
        </form>
      </section>

      <section className="space-y-3 rounded-lg border border-border bg-card p-4">
        <h2 className="text-sm font-semibold">Execution presets ({presets.length})</h2>
        <div className="space-y-1.5">
          {presets.map((pr) => (
            <div key={pr.id} className="flex items-center justify-between gap-2 rounded border border-border px-2.5 py-1.5">
              <div className="min-w-0">
                <div className="font-medium text-foreground">{pr.name}</div>
                <div className="text-[11px] text-muted-foreground">
                  {pr.providerId} / {pr.modelId} · {pr.reasoningLevel} · {pr.permissionMode} · {pr.environmentKind}
                </div>
              </div>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void rpc.call("deletePreset", { presetId: pr.id }).then(() => refresh.bump("projects"))}
              >
                Delete
              </Button>
            </div>
          ))}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void createPreset();
          }}
          className="space-y-2 pt-2"
        >
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <input value={presetName} onChange={(e) => setPresetName(e.target.value)} placeholder="Preset name" className="rounded border border-border bg-background px-2 py-1" />
            <input value={providerId} onChange={(e) => setProviderId(e.target.value)} placeholder="Provider ID" className="rounded border border-border bg-background px-2 py-1" />
            <input value={modelId} onChange={(e) => setModelId(e.target.value)} placeholder="Model ID" className="rounded border border-border bg-background px-2 py-1" />
            <select value={reasoning} onChange={(e) => setReasoning(e.target.value as PresetReasoningLevel)} className="rounded border border-border bg-background px-2 py-1">
              {PRESET_REASONING.map((r) => (
                <option key={r} value={r}>
                  Reasoning: {r}
                </option>
              ))}
            </select>
            <select value={permission} onChange={(e) => setPermission(e.target.value as PresetPermissionMode)} className="rounded border border-border bg-background px-2 py-1">
              {PRESET_PERMISSIONS.map((p) => (
                <option key={p} value={p}>
                  Permission: {p}
                </option>
              ))}
            </select>
            <select value={envKind} onChange={(e) => setEnvKind(e.target.value as PresetEnvironmentKind)} className="rounded border border-border bg-background px-2 py-1">
              {PRESET_ENV_KINDS.map((k) => (
                <option key={k} value={k}>
                  Env: {k}
                </option>
              ))}
            </select>
          </div>
          {envKind === "new-worktree" ? (
            <div className="grid grid-cols-2 gap-2">
              <input value={baseBranch} onChange={(e) => setBaseBranch(e.target.value)} placeholder="Base branch (optional)" className="rounded border border-border bg-background px-2 py-1" />
              <select value={machineId} onChange={(e) => setMachineId(e.target.value)} className="rounded border border-border bg-background px-2 py-1">
                <option value="">Default machine</option>
                {(machinesQuery.data ?? []).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          <textarea
            rows={2}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            placeholder="Default preset instructions…"
            className="w-full rounded border border-border bg-background px-2 py-1"
          />
          <Button type="submit" size="sm" disabled={!presetName.trim() || !providerId.trim() || !modelId.trim()}>
            Add preset
          </Button>
        </form>
      </section>
    </div>
  );
}
