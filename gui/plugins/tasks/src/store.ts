import { createHash, randomBytes } from "node:crypto";
import {
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  TASK_KEY_RE,
  type Attachment,
  type Comment,
  type Folder,
  type Label,
  type Preset,
  type PresetEnvironmentKind,
  type PresetPermissionMode,
  type PresetReasoningLevel,
  type PresetServiceTier,
  type Project,
  type SidebarProjectSummary,
  type Task,
  type TaskMetadata,
  type TaskPriority,
  type TaskSort,
  type TaskStatus,
  type TaskThread,
  type TaskThreadLiveStatus,
} from "./contract.js";
import { applyTasksSchema, type PluginDatabase } from "./schema.js";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const POS_STEP = 1024;
const MIN_GAP = 1e-6;

let lastTs = 0;
let lastRand: Uint8Array = new Uint8Array(10);

export function nextUlid(nowMs = Date.now()): string {
  let rand: Uint8Array;
  if (nowMs <= lastTs) {
    nowMs = lastTs;
    rand = new Uint8Array(lastRand);
    for (let i = 9; i >= 0; i--) {
      if (rand[i]! < 255) {
        rand[i]! += 1;
        break;
      }
      rand[i] = 0;
    }
  } else {
    lastTs = nowMs;
    rand = randomBytes(10);
  }
  lastRand = rand;

  let ts = nowMs;
  const chars = new Array<string>(26);
  for (let i = 9; i >= 0; i--) {
    chars[i] = CROCKFORD[ts % 32]!;
    ts = Math.floor(ts / 32);
  }
  // Encode 80 random bits (10 bytes) into 16 base32 chars
  let bitBuf = 0;
  let bits = 0;
  let out = 10;
  for (let i = 0; i < 10; i++) {
    bitBuf = (bitBuf << 8) | rand[i]!;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      chars[out++] = CROCKFORD[(bitBuf >> bits) & 31]!;
    }
  }
  return chars.join("");
}

export function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

export interface StoredAttachment extends Attachment {
  blobPath: string;
}

export interface ListTasksOptions {
  projectId?: string;
  statuses?: readonly TaskStatus[];
  priorities?: readonly TaskPriority[];
  labelIds?: readonly string[];
  activeOnly?: boolean;
  parentTaskId?: string | null;
  search?: string;
  sort?: TaskSort;
  limit?: number;
  cursor?: string;
}

interface RawFolder {
  id: string;
  name: string;
  parent_folder_id: string | null;
  created_at: string;
}

interface RawProject {
  id: string;
  name: string;
  prefix: string;
  next_task_number: number;
  color: string;
  folder_id: string | null;
  linked_room_project_id: string | null;
  created_at: string;
}

interface RawTask {
  id: string;
  project_id: string;
  number: number;
  project_prefix: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  due_date: string | null;
  parent_task_id: string | null;
  position: number;
  created_at: string;
  updated_at: string;
}

interface RawLabel {
  id: string;
  project_id: string;
  name: string;
  color: string;
}

interface RawComment {
  id: string;
  task_id: string;
  kind: Comment["kind"];
  author_name: string;
  preset_name: string | null;
  thread_id: string | null;
  body: string;
  notified_count: number;
  created_at: string;
}

interface RawAttachment {
  id: string;
  task_id: string | null;
  comment_id: string | null;
  file_name: string;
  mime: string;
  size_bytes: number;
  blob_path: string;
  is_image: number;
  created_at: string;
}

interface RawTaskThread {
  id: string;
  task_id: string;
  thread_id: string;
  preset_name: string;
  title: string;
  live_status: TaskThreadLiveStatus;
  attached_at: string;
  updated_at: string;
}

interface RawPreset {
  id: string;
  name: string;
  provider_id: string;
  model_id: string;
  reasoning_level: PresetReasoningLevel;
  service_tier: PresetServiceTier | null;
  permission_mode: PresetPermissionMode;
  environment_kind: PresetEnvironmentKind;
  base_branch: string | null;
  machine_id: string | null;
  instructions: string;
  builtin: number;
  created_at: string;
}

const mapFolder = (r: RawFolder): Folder => ({
  id: r.id,
  name: r.name,
  parentFolderId: r.parent_folder_id,
  createdAt: r.created_at,
});

const mapProject = (r: RawProject): Project => ({
  id: r.id,
  name: r.name,
  prefix: r.prefix,
  nextTaskNumber: r.next_task_number,
  color: r.color,
  folderId: r.folder_id,
  linkedRoomProjectId: r.linked_room_project_id,
  createdAt: r.created_at,
});

const mapLabel = (r: RawLabel): Label => ({
  id: r.id,
  projectId: r.project_id,
  name: r.name,
  color: r.color,
});

const mapComment = (r: RawComment): Comment => ({
  id: r.id,
  taskId: r.task_id,
  kind: r.kind,
  authorName: r.author_name,
  presetName: r.preset_name,
  threadId: r.thread_id,
  body: r.body,
  notifiedCount: r.notified_count,
  createdAt: r.created_at,
});

const mapAttachment = (r: RawAttachment): StoredAttachment => ({
  id: r.id,
  taskId: r.task_id,
  commentId: r.comment_id,
  fileName: r.file_name,
  mime: r.mime,
  sizeBytes: r.size_bytes,
  blobPath: r.blob_path,
  isImage: r.is_image === 1,
  createdAt: r.created_at,
});

export function stripBlobPath(a: StoredAttachment): Attachment {
  return {
    id: a.id,
    taskId: a.taskId,
    commentId: a.commentId,
    fileName: a.fileName,
    mime: a.mime,
    sizeBytes: a.sizeBytes,
    isImage: a.isImage,
    createdAt: a.createdAt,
  };
}

const mapTaskThread = (r: RawTaskThread): TaskThread => ({
  id: r.id,
  taskId: r.task_id,
  threadId: r.thread_id,
  presetName: r.preset_name,
  title: r.title,
  liveStatus: r.live_status,
  attachedAt: r.attached_at,
  updatedAt: r.updated_at,
});

const mapPreset = (r: RawPreset): Preset => ({
  id: r.id,
  name: r.name,
  providerId: r.provider_id,
  modelId: r.model_id,
  reasoningLevel: r.reasoning_level,
  serviceTier: r.service_tier,
  permissionMode: r.permission_mode,
  environmentKind: r.environment_kind,
  baseBranch: r.base_branch,
  machineId: r.machine_id,
  instructions: r.instructions,
  builtin: r.builtin === 1,
  createdAt: r.created_at,
});

const TASK_SELECT = `
  SELECT t.*, p.prefix AS project_prefix
  FROM tasks t
  JOIN projects p ON p.id = t.project_id
`;

const PRIORITY_CASE = `CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 WHEN 'none' THEN 4 ELSE 5 END`;
const DUE_NULL_CASE = `CASE WHEN t.due_date IS NULL THEN 1 ELSE 0 END`;

interface CursorPayload {
  v: 1;
  rev: number;
  sig: string;
  offset: number;
}

function querySignature(opts: ListTasksOptions, sort: TaskSort): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        projectId: opts.projectId ?? null,
        statuses: opts.statuses ? [...opts.statuses].sort() : null,
        priorities: opts.priorities ? [...opts.priorities].sort() : null,
        labelIds: opts.labelIds ? [...opts.labelIds].sort() : null,
        activeOnly: Boolean(opts.activeOnly),
        parentTaskId: opts.parentTaskId === undefined ? "__any__" : opts.parentTaskId,
        search: opts.search?.trim() ?? "",
        sort,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

export class TasksDb {
  readonly db: PluginDatabase;

  constructor(db: PluginDatabase) {
    this.db = db;
    applyTasksSchema(db);
  }

  tx<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  getListRevision(): number {
    const row = this.db.prepare<[], { revision: number }>("SELECT revision FROM task_list_revision WHERE id = 1").get();
    return row?.revision ?? 0;
  }

  #hydrateTasks(rows: RawTask[]): Task[] {
    if (rows.length === 0) return [];
    const byTask = this.labelIdsByTask(rows.map((r) => r.id));
    return rows.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      number: r.number,
      key: `${r.project_prefix}-${r.number}`,
      title: r.title,
      description: r.description,
      status: r.status,
      priority: r.priority,
      dueDate: r.due_date,
      parentTaskId: r.parent_task_id,
      position: r.position,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      labelIds: byTask.get(r.id) ?? [],
    }));
  }

  labelIdsByTask(taskIds: readonly string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const id of taskIds) out.set(id, []);
    for (let i = 0; i < taskIds.length; i += 400) {
      const batch = taskIds.slice(i, i + 400);
      if (batch.length === 0) continue;
      const ph = batch.map(() => "?").join(",");
      const rows = this.db
        .prepare<string[], { task_id: string; label_id: string }>(
          `SELECT task_id, label_id FROM task_labels WHERE task_id IN (${ph}) ORDER BY task_id, label_id`,
        )
        .all(...batch);
      for (const r of rows) out.get(r.task_id)?.push(r.label_id);
    }
    return out;
  }

  // ---- Folders ----

  createFolder(input: { name: string; parentFolderId?: string | null }): Folder {
    const id = nextUlid();
    const now = new Date().toISOString();
    if (input.parentFolderId) {
      if (!this.getFolder(input.parentFolderId)) throw new Error(`Folder not found: ${input.parentFolderId}`);
    }
    this.db
      .prepare("INSERT INTO folders (id, name, parent_folder_id, created_at) VALUES (?, ?, ?, ?)")
      .run(id, input.name.trim(), input.parentFolderId ?? null, now);
    return this.getFolder(id)!;
  }

  getFolder(id: string): Folder | null {
    const row = this.db.prepare<[string], RawFolder>("SELECT * FROM folders WHERE id = ?").get(id);
    return row ? mapFolder(row) : null;
  }

  listFolders(): Folder[] {
    return this.db
      .prepare<[], RawFolder>("SELECT * FROM folders ORDER BY name COLLATE NOCASE, id")
      .all()
      .map(mapFolder);
  }

  updateFolder(id: string, changes: { name?: string; parentFolderId?: string | null }): Folder {
    const existing = this.getFolder(id);
    if (!existing) throw new Error(`Folder not found: ${id}`);
    const nextParent = changes.parentFolderId !== undefined ? changes.parentFolderId : existing.parentFolderId;
    if (nextParent !== null) {
      if (nextParent === id) throw new Error("A folder cannot be moved inside itself");
      // Walk ancestors to prevent cycles
      let cur: string | null = nextParent;
      while (cur) {
        if (cur === id) throw new Error("Cannot create a circular folder hierarchy");
        const ancestor = this.getFolder(cur);
        if (!ancestor) throw new Error(`Folder not found: ${cur}`);
        cur = ancestor.parentFolderId;
      }
    }
    const nextName = changes.name !== undefined ? changes.name.trim() : existing.name;
    this.db.prepare("UPDATE folders SET name = ?, parent_folder_id = ? WHERE id = ?").run(nextName, nextParent, id);
    return this.getFolder(id)!;
  }

  deleteFolder(id: string): { deleted: boolean; movedProjectIds: string[]; movedFolderIds: string[] } {
    return this.tx(() => {
      if (!this.getFolder(id)) return { deleted: false, movedProjectIds: [], movedFolderIds: [] };
      const movedProjects = this.db
        .prepare<[string], { id: string }>("SELECT id FROM projects WHERE folder_id = ? ORDER BY id")
        .all(id)
        .map((r) => r.id);
      const movedFolders = this.db
        .prepare<[string], { id: string }>("SELECT id FROM folders WHERE parent_folder_id = ? ORDER BY id")
        .all(id)
        .map((r) => r.id);
      this.db.prepare("UPDATE projects SET folder_id = NULL WHERE folder_id = ?").run(id);
      this.db.prepare("UPDATE folders SET parent_folder_id = NULL WHERE parent_folder_id = ?").run(id);
      this.db.prepare("DELETE FROM folders WHERE id = ?").run(id);
      return { deleted: true, movedProjectIds: movedProjects, movedFolderIds: movedFolders };
    });
  }

  // ---- Projects ----

  createProject(input: {
    name: string;
    prefix: string;
    color: string;
    folderId?: string | null;
    linkedRoomProjectId?: string | null;
  }): Project {
    const id = nextUlid();
    const now = new Date().toISOString();
    const prefix = input.prefix.trim().toUpperCase();
    if (input.folderId && !this.getFolder(input.folderId)) {
      throw new Error(`Folder not found: ${input.folderId}`);
    }
    this.db
      .prepare(
        `INSERT INTO projects (id, name, prefix, next_task_number, color, folder_id, linked_room_project_id, created_at)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?)`,
      )
      .run(id, input.name.trim(), prefix, input.color.trim(), input.folderId ?? null, input.linkedRoomProjectId ?? null, now);
    return this.getProject(id)!;
  }

  getProject(id: string): Project | null {
    const row = this.db.prepare<[string], RawProject>("SELECT * FROM projects WHERE id = ?").get(id);
    return row ? mapProject(row) : null;
  }

  listProjects(folderId?: string | null): Project[] {
    if (folderId === undefined) {
      return this.db
        .prepare<[], RawProject>("SELECT * FROM projects ORDER BY name COLLATE NOCASE, id")
        .all()
        .map(mapProject);
    }
    if (folderId === null) {
      return this.db
        .prepare<[], RawProject>("SELECT * FROM projects WHERE folder_id IS NULL ORDER BY name COLLATE NOCASE, id")
        .all()
        .map(mapProject);
    }
    return this.db
      .prepare<[string], RawProject>("SELECT * FROM projects WHERE folder_id = ? ORDER BY name COLLATE NOCASE, id")
      .all(folderId)
      .map(mapProject);
  }

  updateProject(
    id: string,
    changes: { name?: string; color?: string; folderId?: string | null; linkedRoomProjectId?: string | null },
  ): Project {
    const cur = this.getProject(id);
    if (!cur) throw new Error(`Project not found: ${id}`);
    if (changes.folderId !== undefined && changes.folderId !== null && !this.getFolder(changes.folderId)) {
      throw new Error(`Folder not found: ${changes.folderId}`);
    }
    this.db
      .prepare("UPDATE projects SET name = ?, color = ?, folder_id = ?, linked_room_project_id = ? WHERE id = ?")
      .run(
        changes.name !== undefined ? changes.name.trim() : cur.name,
        changes.color !== undefined ? changes.color.trim() : cur.color,
        changes.folderId !== undefined ? changes.folderId : cur.folderId,
        changes.linkedRoomProjectId !== undefined ? changes.linkedRoomProjectId : cur.linkedRoomProjectId,
        id,
      );
    return this.getProject(id)!;
  }

  hasProjectPrefix(prefix: string, excludeId?: string): boolean {
    const row = excludeId
      ? this.db
          .prepare<[string, string], { ok: number }>("SELECT 1 AS ok FROM projects WHERE prefix = ? COLLATE NOCASE AND id <> ? LIMIT 1")
          .get(prefix.toUpperCase(), excludeId)
      : this.db
          .prepare<[string], { ok: number }>("SELECT 1 AS ok FROM projects WHERE prefix = ? COLLATE NOCASE LIMIT 1")
          .get(prefix.toUpperCase());
    return Boolean(row);
  }

  renameProjectPrefix(id: string, prefix: string): Project {
    const cur = this.getProject(id);
    if (!cur) throw new Error(`Project not found: ${id}`);
    this.db.prepare("UPDATE projects SET prefix = ? WHERE id = ?").run(prefix.toUpperCase(), id);
    return this.getProject(id)!;
  }

  projectTaskCount(projectId: string): number {
    return (
      this.db.prepare<[string], { n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?").get(projectId)?.n ?? 0
    );
  }

  deleteProject(id: string): boolean {
    return this.db.prepare("DELETE FROM projects WHERE id = ?").run(id).changes > 0;
  }

  // ---- Tasks ----

  #nextPosition(projectId: string, status: TaskStatus): number {
    const row = this.db
      .prepare<[string, string], { max_pos: number | null }>(
        "SELECT MAX(position) AS max_pos FROM tasks WHERE project_id = ? AND status = ?",
      )
      .get(projectId, status);
    return row?.max_pos != null ? row.max_pos + POS_STEP : POS_STEP;
  }

  createTask(input: {
    projectId: string;
    title: string;
    description?: string;
    status?: TaskStatus;
    priority?: TaskPriority;
    dueDate?: string | null;
    parentTaskId?: string | null;
    labelIds?: readonly string[];
  }): Task {
    return this.tx(() => {
      const proj = this.getProject(input.projectId);
      if (!proj) throw new Error(`Project not found: ${input.projectId}`);
      const id = nextUlid();
      const now = new Date().toISOString();
      const status = input.status ?? "backlog";
      const number = proj.nextTaskNumber;
      const pos = this.#nextPosition(proj.id, status);

      this.db.prepare("UPDATE projects SET next_task_number = ? WHERE id = ?").run(number + 1, proj.id);
      this.db
        .prepare(
          `INSERT INTO tasks (id, project_id, number, title, description, status, priority, due_date, parent_task_id, position, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          proj.id,
          number,
          input.title.trim(),
          input.description ?? "",
          status,
          input.priority ?? "none",
          input.dueDate ?? null,
          input.parentTaskId ?? null,
          pos,
          now,
          now,
        );

      if (input.labelIds?.length) {
        const ins = this.db.prepare("INSERT OR IGNORE INTO task_labels (task_id, label_id) VALUES (?, ?)");
        for (const lid of input.labelIds) ins.run(id, lid);
      }
      return this.getTask(id)!;
    });
  }

  getTask(id: string): Task | null {
    const row = this.db.prepare<[string], RawTask>(`${TASK_SELECT} WHERE t.id = ?`).get(id);
    return row ? this.#hydrateTasks([row])[0]! : null;
  }

  getTaskByKey(key: string): Task | null {
    const m = TASK_KEY_RE.exec(key.trim());
    if (!m) return null;
    const prefix = m[1]!.toUpperCase();
    const num = Number.parseInt(m[2]!, 10);
    if (!Number.isSafeInteger(num) || num < 1) return null;
    const row = this.db
      .prepare<[string, number], RawTask>(`${TASK_SELECT} WHERE p.prefix = ? COLLATE NOCASE AND t.number = ?`)
      .get(prefix, num);
    return row ? this.#hydrateTasks([row])[0]! : null;
  }

  listSubtasks(parentTaskId: string): Task[] {
    const rows = this.db
      .prepare<[string], RawTask>(`${TASK_SELECT} WHERE t.parent_task_id = ? ORDER BY t.position ASC, t.id ASC`)
      .all(parentTaskId);
    return this.#hydrateTasks(rows);
  }

  updateTask(
    id: string,
    changes: {
      title?: string;
      description?: string;
      status?: TaskStatus;
      priority?: TaskPriority;
      dueDate?: string | null;
      parentTaskId?: string | null;
      labelIds?: readonly string[];
    },
  ): Task {
    return this.tx(() => {
      const cur = this.getTask(id);
      if (!cur) throw new Error(`Task not found: ${id}`);
      const nextStatus = changes.status ?? cur.status;
      const nextPos = nextStatus !== cur.status ? this.#nextPosition(cur.projectId, nextStatus) : cur.position;
      this.db
        .prepare(
          `UPDATE tasks
           SET title = ?, description = ?, status = ?, priority = ?, due_date = ?, parent_task_id = ?, position = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          changes.title !== undefined ? changes.title.trim() : cur.title,
          changes.description !== undefined ? changes.description : cur.description,
          nextStatus,
          changes.priority ?? cur.priority,
          changes.dueDate !== undefined ? changes.dueDate : cur.dueDate,
          changes.parentTaskId !== undefined ? changes.parentTaskId : cur.parentTaskId,
          nextPos,
          new Date().toISOString(),
          id,
        );
      if (changes.labelIds !== undefined) {
        this.db.prepare("DELETE FROM task_labels WHERE task_id = ?").run(id);
        const ins = this.db.prepare("INSERT OR IGNORE INTO task_labels (task_id, label_id) VALUES (?, ?)");
        for (const lid of changes.labelIds) ins.run(id, lid);
      }
      return this.getTask(id)!;
    });
  }

  boardMove(
    taskId: string,
    input: { status: TaskStatus; beforeTaskId?: string | null; afterTaskId?: string | null },
  ): Task {
    return this.tx(() => {
      const cur = this.getTask(taskId);
      if (!cur) throw new Error(`Task not found: ${taskId}`);
      const siblings = this.db
        .prepare<[string, string, string], { id: string; position: number }>(
          "SELECT id, position FROM tasks WHERE project_id = ? AND status = ? AND id <> ? ORDER BY position ASC, id ASC",
        )
        .all(cur.projectId, input.status, taskId);

      const beforePos = input.beforeTaskId ? siblings.find((s) => s.id === input.beforeTaskId)?.position : undefined;
      const afterPos = input.afterTaskId ? siblings.find((s) => s.id === input.afterTaskId)?.position : undefined;

      let nextPos: number;
      if (afterPos !== undefined && beforePos !== undefined) {
        if (Math.abs(beforePos - afterPos) <= MIN_GAP) {
          // Rebalance sibling column cleanly and recompute
          const upd = this.db.prepare("UPDATE tasks SET position = ? WHERE id = ?");
          siblings.forEach((s, i) => upd.run((i + 1) * POS_STEP, s.id));
          const aIdx = siblings.findIndex((s) => s.id === input.afterTaskId);
          const bIdx = siblings.findIndex((s) => s.id === input.beforeTaskId);
          nextPos = (((aIdx + 1) + (bIdx + 1)) / 2) * POS_STEP;
        } else {
          nextPos = (afterPos + beforePos) / 2;
        }
      } else if (beforePos !== undefined) {
        const idx = siblings.findIndex((s) => s.id === input.beforeTaskId);
        const prev = idx > 0 ? siblings[idx - 1]!.position : undefined;
        nextPos = prev !== undefined ? (prev + beforePos) / 2 : beforePos - POS_STEP;
      } else if (afterPos !== undefined) {
        const idx = siblings.findIndex((s) => s.id === input.afterTaskId);
        const next = idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1]!.position : undefined;
        nextPos = next !== undefined ? (afterPos + next) / 2 : afterPos + POS_STEP;
      } else {
        const last = siblings[siblings.length - 1];
        nextPos = last ? last.position + POS_STEP : POS_STEP;
      }

      this.db
        .prepare("UPDATE tasks SET status = ?, position = ?, updated_at = ? WHERE id = ?")
        .run(input.status, nextPos, new Date().toISOString(), taskId);
      return this.getTask(taskId)!;
    });
  }

  deleteTask(id: string): boolean {
    return this.db.prepare("DELETE FROM tasks WHERE id = ?").run(id).changes > 0;
  }

  listTasksPage(opts: ListTasksOptions = {}): { tasks: Task[]; nextCursor: string | null } {
    const sort: TaskSort = opts.sort ?? "manual";
    const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, opts.limit ?? DEFAULT_PAGE_LIMIT));
    const rev = this.getListRevision();
    const sig = querySignature(opts, sort);
    let offset = 0;

    if (opts.cursor) {
      let decoded: CursorPayload;
      try {
        decoded = JSON.parse(Buffer.from(opts.cursor, "base64url").toString("utf8")) as CursorPayload;
      } catch {
        throw new Error("Invalid task pagination cursor");
      }
      if (decoded.v !== 1 || decoded.sig !== sig || decoded.rev !== rev || !Number.isInteger(decoded.offset) || decoded.offset < 0) {
        throw new Error("Task pagination cursor is stale or does not match query; restart without cursor");
      }
      offset = decoded.offset;
    }

    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (opts.projectId) {
      clauses.push("t.project_id = ?");
      params.push(opts.projectId);
    }
    if (opts.statuses?.length) {
      clauses.push(`t.status IN (${opts.statuses.map(() => "?").join(",")})`);
      params.push(...opts.statuses);
    }
    if (opts.priorities?.length) {
      clauses.push(`t.priority IN (${opts.priorities.map(() => "?").join(",")})`);
      params.push(...opts.priorities);
    }
    if (opts.labelIds?.length) {
      clauses.push(
        `EXISTS (SELECT 1 FROM task_labels tl WHERE tl.task_id = t.id AND tl.label_id IN (${opts.labelIds.map(() => "?").join(",")}))`,
      );
      params.push(...opts.labelIds);
    }
    if (opts.activeOnly) {
      clauses.push(
        `EXISTS (SELECT 1 FROM task_threads tt WHERE tt.task_id = t.id AND tt.live_status IN ('starting', 'working'))`,
      );
    }
    if (opts.parentTaskId !== undefined) {
      if (opts.parentTaskId === null) clauses.push("t.parent_task_id IS NULL");
      else {
        clauses.push("t.parent_task_id = ?");
        params.push(opts.parentTaskId);
      }
    }
    const q = opts.search?.trim();
    if (q) {
      const like = `%${escapeLike(q)}%`;
      clauses.push(`((p.prefix || '-' || t.number) LIKE ? ESCAPE '\\' OR t.title LIKE ? ESCAPE '\\' OR t.description LIKE ? ESCAPE '\\')`);
      params.push(like, like, like);
    }

    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const orderBy =
      sort === "priority"
        ? `ORDER BY ${PRIORITY_CASE} ASC, ${DUE_NULL_CASE} ASC, t.due_date ASC, t.project_id ASC, t.status ASC, t.position ASC, t.id ASC`
        : sort === "due"
          ? `ORDER BY ${DUE_NULL_CASE} ASC, t.due_date ASC, ${PRIORITY_CASE} ASC, t.project_id ASC, t.status ASC, t.position ASC, t.id ASC`
          : `ORDER BY t.project_id ASC, t.status ASC, t.position ASC, t.id ASC`;

    const rows = this.db
      .prepare<Array<string | number>, RawTask>(`${TASK_SELECT} ${where} ${orderBy} LIMIT ? OFFSET ?`)
      .all(...params, limit + 1, offset);

    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore
      ? Buffer.from(JSON.stringify({ v: 1, rev, sig, offset: offset + limit } satisfies CursorPayload), "utf8").toString("base64url")
      : null;

    return { tasks: this.#hydrateTasks(slice), nextCursor };
  }

  // ---- Labels ----

  createLabel(input: { projectId: string; name: string; color: string }): Label {
    if (!this.getProject(input.projectId)) throw new Error(`Project not found: ${input.projectId}`);
    const id = nextUlid();
    this.db
      .prepare("INSERT INTO labels (id, project_id, name, color) VALUES (?, ?, ?, ?)")
      .run(id, input.projectId, input.name.trim(), input.color.trim());
    return this.getLabel(id)!;
  }

  getLabel(id: string): Label | null {
    const row = this.db.prepare<[string], RawLabel>("SELECT * FROM labels WHERE id = ?").get(id);
    return row ? mapLabel(row) : null;
  }

  listLabels(projectId: string): Label[] {
    return this.db
      .prepare<[string], RawLabel>("SELECT * FROM labels WHERE project_id = ? ORDER BY name COLLATE NOCASE, id")
      .all(projectId)
      .map(mapLabel);
  }

  listLabelsForTask(taskId: string): Label[] {
    return this.db
      .prepare<[string], RawLabel>(
        `SELECT l.* FROM labels l JOIN task_labels tl ON tl.label_id = l.id WHERE tl.task_id = ? ORDER BY l.name COLLATE NOCASE, l.id`,
      )
      .all(taskId)
      .map(mapLabel);
  }

  updateLabel(id: string, changes: { name?: string; color?: string }): Label {
    const cur = this.getLabel(id);
    if (!cur) throw new Error(`Label not found: ${id}`);
    this.db
      .prepare("UPDATE labels SET name = ?, color = ? WHERE id = ?")
      .run(changes.name !== undefined ? changes.name.trim() : cur.name, changes.color !== undefined ? changes.color.trim() : cur.color, id);
    return this.getLabel(id)!;
  }

  deleteLabel(id: string): boolean {
    return this.db.prepare("DELETE FROM labels WHERE id = ?").run(id).changes > 0;
  }

  // ---- Comments ----

  createComment(input: {
    taskId: string;
    kind: Comment["kind"];
    authorName: string;
    presetName?: string | null;
    threadId?: string | null;
    body: string;
    notifiedCount?: number;
  }): Comment {
    const id = nextUlid();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO comments (id, task_id, kind, author_name, preset_name, thread_id, body, notified_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.taskId,
        input.kind,
        input.authorName.trim(),
        input.presetName ?? null,
        input.threadId ?? null,
        input.body,
        input.notifiedCount ?? 0,
        now,
      );
    return this.getComment(id)!;
  }

  getComment(id: string): Comment | null {
    const row = this.db.prepare<[string], RawComment>("SELECT * FROM comments WHERE id = ?").get(id);
    return row ? mapComment(row) : null;
  }

  updateCommentNotified(id: string, notifiedCount: number): Comment {
    this.db.prepare("UPDATE comments SET notified_count = ? WHERE id = ?").run(notifiedCount, id);
    return this.getComment(id)!;
  }

  listComments(taskId: string): Comment[] {
    return this.db
      .prepare<[string], RawComment>("SELECT * FROM comments WHERE task_id = ? ORDER BY created_at ASC, id ASC")
      .all(taskId)
      .map(mapComment);
  }

  getLatestAgentComment(taskId: string, excludeCommentId?: string): Comment | null {
    const row = excludeCommentId
      ? this.db
          .prepare<[string, string], RawComment>(
            `SELECT * FROM comments WHERE task_id = ? AND kind = 'agent' AND thread_id IS NOT NULL AND id <> ? ORDER BY created_at DESC, id DESC LIMIT 1`,
          )
          .get(taskId, excludeCommentId)
      : this.db
          .prepare<[string], RawComment>(
            `SELECT * FROM comments WHERE task_id = ? AND kind = 'agent' AND thread_id IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1`,
          )
          .get(taskId);
    return row ? mapComment(row) : null;
  }

  // ---- Attachments ----

  createAttachment(input: {
    taskId?: string | null;
    commentId?: string | null;
    fileName: string;
    mime: string;
    sizeBytes: number;
    blobPath: string;
    isImage: boolean;
  }): StoredAttachment {
    const id = nextUlid();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO attachments (id, task_id, comment_id, file_name, mime, size_bytes, blob_path, is_image, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.taskId ?? null, input.commentId ?? null, input.fileName, input.mime, input.sizeBytes, input.blobPath, input.isImage ? 1 : 0, now);
    return this.getAttachment(id)!;
  }

  getAttachment(id: string): StoredAttachment | null {
    const row = this.db.prepare<[string], RawAttachment>("SELECT * FROM attachments WHERE id = ?").get(id);
    return row ? mapAttachment(row) : null;
  }

  updateAttachmentBlobPath(id: string, blobPath: string): StoredAttachment {
    this.db.prepare("UPDATE attachments SET blob_path = ? WHERE id = ?").run(blobPath, id);
    return this.getAttachment(id)!;
  }

  deleteAttachment(id: string): boolean {
    return this.db.prepare("DELETE FROM attachments WHERE id = ?").run(id).changes > 0;
  }

  listAttachmentsForTask(taskId: string): StoredAttachment[] {
    return this.db
      .prepare<[string], RawAttachment>("SELECT * FROM attachments WHERE task_id = ? ORDER BY created_at ASC, id ASC")
      .all(taskId)
      .map(mapAttachment);
  }

  listAttachmentsForComment(commentId: string): StoredAttachment[] {
    return this.db
      .prepare<[string], RawAttachment>("SELECT * FROM attachments WHERE comment_id = ? ORDER BY created_at ASC, id ASC")
      .all(commentId)
      .map(mapAttachment);
  }

  listAllAttachmentsForTaskTree(taskIds: readonly string[]): StoredAttachment[] {
    if (taskIds.length === 0) return [];
    const ph = taskIds.map(() => "?").join(",");
    return this.db
      .prepare<string[], RawAttachment>(
        `SELECT a.* FROM attachments a
         LEFT JOIN comments c ON c.id = a.comment_id
         WHERE a.task_id IN (${ph}) OR c.task_id IN (${ph})
         ORDER BY a.created_at ASC, a.id ASC`,
      )
      .all(...taskIds, ...taskIds)
      .map(mapAttachment);
  }

  // ---- Task Threads ----

  upsertTaskThread(input: {
    taskId: string;
    threadId: string;
    presetName: string;
    title: string;
    liveStatus: TaskThreadLiveStatus;
  }): TaskThread {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare<[string, string], RawTaskThread>("SELECT * FROM task_threads WHERE task_id = ? AND thread_id = ?")
      .get(input.taskId, input.threadId);
    if (existing) {
      this.db
        .prepare("UPDATE task_threads SET preset_name = ?, title = ?, live_status = ?, updated_at = ? WHERE id = ?")
        .run(input.presetName, input.title, input.liveStatus, now, existing.id);
      return mapTaskThread(this.db.prepare<[string], RawTaskThread>("SELECT * FROM task_threads WHERE id = ?").get(existing.id)!);
    }
    const id = nextUlid();
    this.db
      .prepare(
        `INSERT INTO task_threads (id, task_id, thread_id, preset_name, title, live_status, attached_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.taskId, input.threadId, input.presetName, input.title, input.liveStatus, now, now);
    return mapTaskThread(this.db.prepare<[string], RawTaskThread>("SELECT * FROM task_threads WHERE id = ?").get(id)!);
  }

  updateTaskThreadStatus(id: string, liveStatus: TaskThreadLiveStatus): void {
    this.db.prepare("UPDATE task_threads SET live_status = ?, updated_at = ? WHERE id = ?").run(liveStatus, new Date().toISOString(), id);
  }

  deleteTaskThread(taskId: string, threadId: string): boolean {
    return this.db.prepare("DELETE FROM task_threads WHERE task_id = ? AND thread_id = ?").run(taskId, threadId).changes > 0;
  }

  listTaskThreads(taskId: string): TaskThread[] {
    return this.db
      .prepare<[string], RawTaskThread>("SELECT * FROM task_threads WHERE task_id = ? ORDER BY attached_at DESC, id DESC")
      .all(taskId)
      .map(mapTaskThread);
  }

  listTaskThreadsByThread(threadId: string): TaskThread[] {
    return this.db
      .prepare<[string], RawTaskThread>("SELECT * FROM task_threads WHERE thread_id = ? ORDER BY attached_at ASC, id ASC")
      .all(threadId)
      .map(mapTaskThread);
  }

  listUnfinishedTaskThreads(): TaskThread[] {
    return this.db
      .prepare<[], RawTaskThread>("SELECT * FROM task_threads WHERE live_status NOT IN ('completed', 'failed') ORDER BY updated_at ASC")
      .all()
      .map(mapTaskThread);
  }

  hasUnfinishedTaskThreads(): boolean {
    return Boolean(
      this.db.prepare<[], { ok: number }>("SELECT 1 AS ok FROM task_threads WHERE live_status NOT IN ('completed', 'failed') LIMIT 1").get(),
    );
  }

  getTaskMetadata(taskIds: readonly string[]): TaskMetadata[] {
    if (taskIds.length === 0) return [];
    const ph = taskIds.map(() => "?").join(",");
    const active = this.db
      .prepare<string[], RawTaskThread>(
        `SELECT * FROM task_threads WHERE task_id IN (${ph}) AND live_status IN ('starting', 'working') ORDER BY attached_at DESC, id DESC`,
      )
      .all(...taskIds)
      .map(mapTaskThread);
    const counts = this.db
      .prepare<string[], { tid: string; n: number }>(
        `SELECT COALESCE(a.task_id, c.task_id) AS tid, COUNT(*) AS n
         FROM attachments a
         LEFT JOIN comments c ON c.id = a.comment_id
         WHERE a.task_id IN (${ph}) OR c.task_id IN (${ph})
         GROUP BY tid`,
      )
      .all(...taskIds, ...taskIds);
    const threadsMap = new Map<string, TaskThread[]>();
    for (const t of active) {
      const arr = threadsMap.get(t.taskId) ?? [];
      arr.push(t);
      threadsMap.set(t.taskId, arr);
    }
    const countMap = new Map(counts.map((c) => [c.tid, c.n]));
    return taskIds.map((taskId) => ({
      taskId,
      activeThreads: threadsMap.get(taskId) ?? [],
      attachmentCount: countMap.get(taskId) ?? 0,
    }));
  }

  // ---- Presets ----

  createPreset(input: {
    name: string;
    providerId: string;
    modelId: string;
    reasoningLevel: PresetReasoningLevel;
    serviceTier?: PresetServiceTier | null;
    permissionMode: PresetPermissionMode;
    environmentKind?: PresetEnvironmentKind;
    baseBranch?: string | null;
    machineId?: string | null;
    instructions?: string;
    builtin?: boolean;
  }): Preset {
    const id = nextUlid();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO presets (id, name, provider_id, model_id, reasoning_level, service_tier, permission_mode, environment_kind, base_branch, machine_id, instructions, builtin, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name.trim(),
        input.providerId.trim(),
        input.modelId.trim(),
        input.reasoningLevel,
        input.serviceTier ?? null,
        input.permissionMode,
        input.environmentKind ?? "project-default",
        input.baseBranch ?? null,
        input.machineId ?? null,
        input.instructions ?? "",
        input.builtin ? 1 : 0,
        now,
      );
    return this.getPreset(id)!;
  }

  getPreset(id: string): Preset | null {
    const row = this.db.prepare<[string], RawPreset>("SELECT * FROM presets WHERE id = ?").get(id);
    return row ? mapPreset(row) : null;
  }

  listPresets(): Preset[] {
    return this.db
      .prepare<[], RawPreset>("SELECT * FROM presets ORDER BY builtin DESC, name COLLATE NOCASE, id")
      .all()
      .map(mapPreset);
  }

  updatePreset(
    id: string,
    changes: Partial<{
      name: string;
      providerId: string;
      modelId: string;
      reasoningLevel: PresetReasoningLevel;
      serviceTier: PresetServiceTier | null;
      permissionMode: PresetPermissionMode;
      environmentKind: PresetEnvironmentKind;
      baseBranch: string | null;
      machineId: string | null;
      instructions: string;
    }>,
  ): Preset {
    const cur = this.getPreset(id);
    if (!cur) throw new Error(`Preset not found: ${id}`);
    const envKind = changes.environmentKind ?? cur.environmentKind;
    const baseBranch = envKind === "project-default" ? null : changes.baseBranch !== undefined ? changes.baseBranch : cur.baseBranch;
    const machineId = envKind === "project-default" ? null : changes.machineId !== undefined ? changes.machineId : cur.machineId;
    this.db
      .prepare(
        `UPDATE presets
         SET name = ?, provider_id = ?, model_id = ?, reasoning_level = ?, service_tier = ?, permission_mode = ?,
             environment_kind = ?, base_branch = ?, machine_id = ?, instructions = ?
         WHERE id = ?`,
      )
      .run(
        changes.name !== undefined ? changes.name.trim() : cur.name,
        changes.providerId !== undefined ? changes.providerId.trim() : cur.providerId,
        changes.modelId !== undefined ? changes.modelId.trim() : cur.modelId,
        changes.reasoningLevel ?? cur.reasoningLevel,
        changes.serviceTier !== undefined ? changes.serviceTier : cur.serviceTier,
        changes.permissionMode ?? cur.permissionMode,
        envKind,
        baseBranch,
        machineId,
        changes.instructions !== undefined ? changes.instructions : cur.instructions,
        id,
      );
    return this.getPreset(id)!;
  }

  deletePreset(id: string): boolean {
    return this.db.prepare("DELETE FROM presets WHERE id = ?").run(id).changes > 0;
  }

  // ---- Sidebar summaries ----

  openTaskCount(): number {
    return (
      this.db
        .prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE status NOT IN ('done', 'canceled')")
        .get()?.n ?? 0
    );
  }

  sidebarSummary(): SidebarProjectSummary[] {
    return this.db
      .prepare<[], { project_id: string; task_count: number; active_agent_count: number }>(
        `SELECT p.id AS project_id,
                COUNT(DISTINCT t.id) AS task_count,
                COUNT(DISTINCT CASE WHEN tt.live_status IN ('starting', 'working') THEN tt.thread_id END) AS active_agent_count
         FROM projects p
         LEFT JOIN tasks t ON t.project_id = p.id AND t.parent_task_id IS NULL
         LEFT JOIN task_threads tt ON tt.task_id = t.id
         GROUP BY p.id
         ORDER BY p.name COLLATE NOCASE, p.id`,
      )
      .all()
      .map((r) => ({
        projectId: r.project_id,
        taskCount: r.task_count,
        activeAgentCount: r.active_agent_count,
      }));
  }
}
