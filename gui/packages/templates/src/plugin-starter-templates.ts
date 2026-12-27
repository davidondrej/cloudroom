import {
  derivePluginId,
  PLUGIN_SDK_NPM_VERSION,
  PLUGIN_SDK_PACKAGE_NAME,
  PLUGIN_SDK_VERSION,
} from "@cloudroom/domain";

const CLOUDROOM_UI_REGISTRY_URL =
  "https://www.cloudroom.dev/marketplace/registry/{name}.json";

export function displayNameOf(packageName: string): string {
  return derivePluginId(packageName)
    .split("-")
    .map((seg) => seg.charAt(0).toUpperCase() + seg.slice(1))
    .join(" ");
}

export function bbEnginesFloor(version: string): string {
  const m = /^(\d+)\.(\d+)/.exec(version);
  return m ? `>=${m[1]}.${m[2]}` : ">=0.0";
}

export function renderComponentsJson(_version: string): string {
  return `${JSON.stringify(
    {
      $schema: "https://ui.shadcn.com/schema.json",
      style: "new-york",
      tsx: true,
      tailwind: {
        config: "",
        css: "app.css",
        baseColor: "neutral",
        cssVariables: true,
      },
      aliases: {
        components: "@/components",
        ui: "@/components/ui",
        lib: "@/lib",
        utils: "@/lib/utils",
        hooks: "@/hooks",
      },
      registries: {
        "@cloudroom": CLOUDROOM_UI_REGISTRY_URL,
        "@bb": CLOUDROOM_UI_REGISTRY_URL,
      },
    },
    null,
    2,
  )}\n`;
}

export function renderTsconfig(): string {
  return `${JSON.stringify(
    {
      compilerOptions: {
        strict: true,
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "bundler",
        jsx: "react-jsx",
        lib: ["ES2022", "DOM"],
        types: ["node"],
        paths: { "@/*": ["./*"] },
        noEmit: true,
        skipLibCheck: false,
      },
      include: ["server.ts", "app.tsx", "components", "lib", "hooks"],
    },
    null,
    2,
  )}\n`;
}

export function renderStarterServer(packageName: string): string {
  const id = derivePluginId(packageName);
  const title = displayNameOf(packageName);
  return `// ${packageName} backend entry — KV-backed todo store exposed over RPC, CLI, and realtime.
import { randomUUID } from "node:crypto";
import { defineRpcContract, type RoomPluginApi } from "${PLUGIN_SDK_PACKAGE_NAME}";
import { z } from "zod";

const todoSchema = z.object({
  id: z.string(),
  title: z.string(),
  done: z.boolean(),
  createdAt: z.string(),
});
export type Todo = z.infer<typeof todoSchema>;

export const rpcContract = defineRpcContract({
  todos_list: { input: z.null(), output: z.object({ todos: z.array(todoSchema) }) },
  todos_add: { input: z.object({ title: z.string().trim().min(1).max(200) }), output: todoSchema },
  todos_set_done: { input: z.object({ id: z.string(), done: z.boolean() }), output: todoSchema },
  todos_remove: { input: z.object({ id: z.string() }), output: z.object({ removed: z.boolean() }) },
});

const CHANGED_TOPIC = "todos-changed";

export default async function plugin(room: RoomPluginApi) {
  room.log.info("loaded");

  // Configure via \`room-cli plugin config ${id}\` or Cloudroom Settings.
  const settings = room.settings.define({
    showDone: { type: "boolean", label: "Show completed todos", default: true },
  });
  const { showDone } = await settings.get();

  const loadAll = async (): Promise<Todo[]> => (await room.storage.kv.get<Todo[]>("todos")) ?? [];
  const saveAll = async (items: Todo[]) => {
    await room.storage.kv.set("todos", items);
    room.realtime.publish(CHANGED_TOPIC, { count: items.length });
  };

  const list = async () => {
    const items = await loadAll();
    return showDone ? items : items.filter((item) => !item.done);
  };
  const add = async (text: string): Promise<Todo> => {
    const item: Todo = { id: randomUUID().slice(0, 8), title: text, done: false, createdAt: new Date().toISOString() };
    await saveAll([...(await loadAll()), item]);
    return item;
  };
  const setDone = async (todoId: string, done: boolean): Promise<Todo | null> => {
    const items = await loadAll();
    const target = items.find((item) => item.id === todoId);
    if (!target) return null;
    target.done = done;
    await saveAll(items);
    return target;
  };
  const remove = async (todoId: string): Promise<boolean> => {
    const items = await loadAll();
    const next = items.filter((item) => item.id !== todoId);
    if (next.length === items.length) return false;
    await saveAll(next);
    return true;
  };

  room.rpc.register(rpcContract, {
    todos_list: async () => ({ todos: await list() }),
    todos_add: ({ title: text }) => add(text),
    todos_set_done: async ({ id: todoId, done }) => {
      const updated = await setDone(todoId, done);
      if (!updated) throw new Error(\`No todo with id \${todoId}\`);
      return updated;
    },
    todos_remove: async ({ id: todoId }) => ({ removed: await remove(todoId) }),
  });

  const help = [
    "Usage:",
    "  room-cli ${id} list [--json]",
    "  room-cli ${id} add <title> [--json]",
    "  room-cli ${id} done <todo-id> [--json]",
    "  room-cli ${id} undo <todo-id> [--json]",
    "  room-cli ${id} remove <todo-id> [--json]",
  ].join("\\n");
  const formatLine = (t: Todo) => \`[\${t.done ? "x" : " "}] \${t.id}  \${t.title}\`;

  room.cli.register({
    name: "${id}",
    summary: "Manage the ${title} plugin's example todo list",
    commands: [
      { name: "list", summary: "List todos", usage: "room-cli ${id} list [--json]" },
      { name: "add", summary: "Add a todo", usage: "room-cli ${id} add <title> [--json]" },
      { name: "done", summary: "Mark a todo done", usage: "room-cli ${id} done <todo-id> [--json]" },
      { name: "undo", summary: "Mark a todo not done", usage: "room-cli ${id} undo <todo-id> [--json]" },
      { name: "remove", summary: "Remove a todo", usage: "room-cli ${id} remove <todo-id> [--json]" },
    ],
    async run(argv) {
      const asJson = argv.includes("--json");
      const [sub, ...rest] = argv.filter((a) => a !== "--json");
      const ok = (val: unknown, text: string) => ({ exitCode: 0, stdout: asJson ? JSON.stringify(val) : text });
      const missing = (todoId: string) => ({
        exitCode: 1,
        stderr: \`No todo with id \${todoId}. Run "room-cli ${id} list" to see ids.\`,
      });

      if (!sub || sub === "help" || sub === "--help") return { exitCode: 0, stdout: help };
      if (sub === "list") {
        const items = await list();
        return ok(items, items.length ? items.map(formatLine).join("\\n") : "No todos.");
      }
      if (sub === "add") {
        const text = rest.join(" ").trim();
        if (text) {
          const created = await add(text);
          return ok(created, \`Added \${formatLine(created)}\`);
        }
      }
      if ((sub === "done" || sub === "undo") && rest.length === 1 && rest[0]) {
        const updated = await setDone(rest[0], sub === "done");
        return updated ? ok(updated, formatLine(updated)) : missing(rest[0]);
      }
      if (sub === "remove" && rest.length === 1 && rest[0]) {
        return (await remove(rest[0]))
          ? ok({ removed: true, id: rest[0] }, \`Removed \${rest[0]}\`)
          : missing(rest[0]);
      }
      return { exitCode: 1, stderr: help };
    },
  });

  // Register cleanup hooks (stop timers, close sockets, etc.).
  // For a long-running background loop, pass an AbortSignal-driven task:
  //   room.background.service("worker", { async start(signal) { ... } });
  room.onDispose(() => {
    room.log.info("disposed");
  });
}
`;
}

export function renderStarterApp(packageName: string): string {
  const id = derivePluginId(packageName);
  return `// ${packageName} frontend entry — compiled by \`room-cli plugin build\` into dist/app.js + dist/app.css.
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { definePluginApp, useRealtime, useRpc } from "${PLUGIN_SDK_PACKAGE_NAME}/app";
import type { rpcContract, Todo } from "./server";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

function useTodoStore() {
  const rpc = useRpc<typeof rpcContract>();
  const [todos, setTodos] = useState<Todo[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const onError = useCallback((err: unknown) => {
    setError(err instanceof Error ? err.message : String(err));
  }, []);

  const refresh = useCallback(() => {
    rpc.call("todos_list").then((res) => {
      setTodos(res.todos);
      setError(null);
    }, onError);
  }, [rpc, onError]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useRealtime("todos-changed", refresh);
  return { rpc, todos, error, onError, refresh };
}

function Placeholder({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground"
    >
      {children}
    </div>
  );
}

function TodosPage() {
  const { rpc, todos, error, onError, refresh } = useTodoStore();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const title = draft.trim();
    if (!title || busy) return;
    setBusy(true);
    try {
      await rpc.call("todos_add", { title });
      setDraft("");
      refresh();
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  };

  const completed = todos?.filter((t) => t.done).length ?? 0;

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border w-full max-w-3xl px-4 pb-4 pt-3 md:px-5 md:pt-4">
        <p className="text-sm text-muted-foreground">
          Manage this list here or with <code>room-cli ${id}</code>.
        </p>
        <form onSubmit={submit} className="mt-4 flex items-center gap-2">
          <Input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="What needs doing?"
            aria-label="New todo"
          />
          <Button type="submit" disabled={busy || draft.trim() === ""}>
            <Icon name="Plus" className="size-4" />
            Add
          </Button>
        </form>
        {error ? (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <div className="mt-4">
          {todos === null ? (
            <Placeholder>Loading todos…</Placeholder>
          ) : todos.length === 0 ? (
            <Placeholder>
              Nothing to do. Add one above, or run <code>room-cli ${id} add "Ship it"</code>.
            </Placeholder>
          ) : (
            <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card px-4">
              {todos.map((todo) => (
                <li key={todo.id} className="flex items-center gap-3 py-2.5 text-sm">
                  <Checkbox
                    checked={todo.done}
                    onCheckedChange={(v) =>
                      rpc.call("todos_set_done", { id: todo.id, done: v === true }).then(refresh, onError)
                    }
                    aria-label={\`Mark "\${todo.title}" \${todo.done ? "not done" : "done"}\`}
                  />
                  <span className={cn("min-w-0 flex-1 truncate", todo.done && "text-muted-foreground line-through")}>
                    {todo.title}
                  </span>
                  <span className="hidden font-mono text-xs text-muted-foreground sm:inline">{todo.id}</span>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-7 text-muted-foreground hover:text-foreground"
                    aria-label={\`Remove "\${todo.title}"\`}
                    onClick={() => rpc.call("todos_remove", { id: todo.id }).then(refresh, onError)}
                  >
                    <Icon name="Trash2" className="size-4" />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
        {todos && todos.length > 0 ? (
          <p className="mt-2 text-xs text-muted-foreground">
            {completed} of {todos.length} done
          </p>
        ) : null}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "example-todos",
    title: "Example todos",
    icon: "ListTodo",
    path: "example-todos",
    component: TodosPage,
  });
});
`;
}

export function renderStarterSkill(packageName: string): string {
  const id = derivePluginId(packageName);
  const title = displayNameOf(packageName);
  return `---
name: example-todos
description: Read and update the ${title} plugin's example todo list via \`room-cli ${id}\`. Use when the user asks to add, complete, reopen, remove, or review todos, or when tracking task steps as todos.
---

# Example todos

Use \`room-cli ${id}\` to inspect and update the shared todo list shown in the sidebar. Changes made via CLI or UI sync immediately.

## Commands

- \`room-cli ${id} list [--json]\` — list todos and their ids (\`[x]\` = done)
- \`room-cli ${id} add <title> [--json]\` — add a new todo
- \`room-cli ${id} done <todo-id> [--json]\` — mark a todo done
- \`room-cli ${id} undo <todo-id> [--json]\` — reopen a todo
- \`room-cli ${id} remove <todo-id> [--json]\` — delete a todo

## Rules

- Run \`room-cli ${id} list\` first to get real ids; never guess an id.
- Mark finished items done with \`done\`; only \`remove\` when asked or deduplicating.
- Update the list only through \`room-cli ${id}\`, never by editing storage or \`cloudroom.db\` directly.
- If a command exits non-zero with "No todo with id", re-run \`room-cli ${id} list\` to refresh stale ids.
`;
}

export function renderStarterOverview(packageName: string): string {
  const id = derivePluginId(packageName);
  return `Keep a lightweight todo list right beside your projects, both in the Cloudroom sidebar and inside every agent thread.

## What you get

- An **Example todos** sidebar page where you can add, check off, reopen, and remove items without leaving the workspace.
- A \`room-cli ${id}\` CLI command that reads and updates the exact same list from any local terminal or agent shell.
- Instant realtime updates, so any edit made in the UI or by an agent shows up across every open window immediately.

## How it works

All todos are stored locally in this plugin's isolated key-value store on your Cloudroom server. Nothing leaves your machine, and the plugin needs no external account, API key, or cloud service.

## For agents

The bundled skill teaches coding agents to inspect existing items with \`room-cli ${id} list\`, add concrete next steps with \`room-cli ${id} add\`, and close finished work with \`room-cli ${id} done\`.
`;
}

export function renderStarterReadme(packageName: string): string {
  const id = derivePluginId(packageName);
  return `# ${packageName}

A starter Cloudroom plugin with a KV-backed todo list across server RPC, CLI, sidebar UI, and an agent skill.

## Files

- \`server.ts\` — backend RPC handlers, \`room-cli ${id}\` command, settings, and realtime events.
- \`app.tsx\` — **Example todos** sidebar page (\`app.slots.navPanel\`) built with vendored shadcn UI components.
- \`skills/example-todos/SKILL.md\` — agent skill for \`room-cli ${id}\`, loaded into threads automatically.
- \`PLUGIN_OVERVIEW.md\` — store listing overview shown below \`room.description\`.

## Install & develop

\`\`\`
npm install
room-cli plugin install .
room-cli plugin reload ${id}
room-cli plugin config ${id}
room-cli plugin config ${id} set showDone false
\`\`\`

Run \`room-cli plugin dev\` to rebuild and reload automatically on save.

## UI components

Components in \`components/ui/\` are vendored source you own — edit them freely. Add more from Cloudroom's component registry (configured in \`components.json\`):

\`\`\`
npx shadcn add @cloudroom/select @cloudroom/table
\`\`\`

Run \`npm install\` before \`room-cli plugin build\`. React and host-shimmed packages (Radix portal primitives, \`sonner\`, \`${PLUGIN_SDK_PACKAGE_NAME}\`) are provided by Cloudroom at runtime so plugins share one host instance. Keep shimmed packages in \`devDependencies\` for typechecking (never in \`dependencies\`, or you will bundle duplicates); \`room-cli plugin types\` keeps them pinned to your host version. Ship \`dist/\` in your npm tarball or Git repo so users never need npm at install time.

## Manifest

\`package.json\` defines how Cloudroom loads and builds the plugin:

- \`room.server\` — backend entry (required).
- \`room.app\` — frontend entry. Omit it (and delete \`app.tsx\`, \`components/\`, \`hooks/\`, \`lib/\`) for a headless plugin.
- \`room.skills\` — skill directories (defaults to \`skills/\`, one skill per folder containing \`SKILL.md\`).
- \`room.name\` and \`room.description\` — display name and short summary.
- \`room.branding\` — required; specify \`icon\` (built-in icon name or relative compact SVG) or \`logo.light\` (plus optional \`logo.dark\`) as relative \`.svg\`, \`.png\`, or \`.webp\` paths.
- \`engines.room\` — Cloudroom app version range (optional).
- \`engines.roomPluginSdk\` — minimum plugin SDK floor (scaffold: \`>=${PLUGIN_SDK_VERSION}\`). Newer compatible SDK versions in the same major continue to load the plugin.
- \`dependencies\` — third-party runtime packages your code imports that Cloudroom does not shim. \`room-cli plugin build\` bundles them into \`dist/\`, and Git installs resolve \`dependencies\` alone — placing runtime imports in \`devDependencies\` will break Git installs.
- \`devDependencies\` — typechecking and build-only packages, including \`${PLUGIN_SDK_PACKAGE_NAME}\` (${PLUGIN_SDK_NPM_VERSION}) and host-shimmed packages.

Run \`room-cli plugin build\` before publishing. It generates \`dist/server.js\` + \`server.meta.json\` and \`dist/app.js\` / \`app.css\` / \`app.meta.json\`, stamping SDK version, artifact format version, plugin identity, and build metadata for managed installs.

## Store listing

Keep \`room.description\` to one crisp sentence (under ~140 chars) and expand on it in \`PLUGIN_OVERVIEW.md\` (aim for 700–1800 chars; hard limit 4000). The submission to the public marketplace requires the file and allows standard Markdown only (headings, lists, emphasis, code, blockquotes, links — no raw HTML, images, tables, footnotes, or task lists). Skip a top-level \`#\` title and avoid repeating \`room.description\` verbatim since the listing page renders both above it.

## Types & API reference

After \`npm install\`, full SDK declarations live at:

\`\`\`
node_modules/${PLUGIN_SDK_PACKAGE_NAME}/bundled-types/room-plugin-sdk.d.ts      # backend
node_modules/${PLUGIN_SDK_PACKAGE_NAME}/bundled-types/room-plugin-sdk-app.d.ts  # frontend
\`\`\`

AI services caveat: Cloudroom rejects the npm types' \`complete\` and \`transcribe\` functions at install time. Declare \`kinds\` with a \`room.host\` entry instead, as covered in the \`plugin-authoring\` skill.

Keep the SDK pin in sync with your installed Cloudroom:

\`\`\`
room-cli plugin types          # sync this plugin's SDK surface to the running Cloudroom
room-cli plugin types --check  # fail in CI if out of sync
\`\`\`

Ask Cloudroom to help build or extend plugins — the \`plugin-authoring\` skill documents the complete API with examples. Source: <https://github.com/davidondrej/cloudroom>.
`;
}
