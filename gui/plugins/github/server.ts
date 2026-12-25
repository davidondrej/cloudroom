import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import { githubRpcContract, positiveIntSchema, repoSlugSchema, type RepoBinding, type SourceThread } from "./src/contract.js";
import { buildAgentPrompt, GhClient, isGhMissingOrOffline, parsePullUrl, splitExtraRepos, type CommandRunner } from "./src/gh.js";
import { GithubStore } from "./src/store.js";

export { githubRpcContract } from "./src/contract.js";

const POLL_INTERVAL_MS = 15 * 60_000;
const RETRY_BASE_MS = 30_000;
const RETRY_CAP_MS = 5 * 60_000;

const CLI_HELP = [
  "Usage:",
  "  room-cli github repos              List tracked repositories",
  "  room-cli github issues [repo]      List cached open issues",
  "  room-cli github prs [repo]         List cached open pull requests",
  "  room-cli github sync               Refresh the cache from GitHub now",
].join("\n");

export interface GithubPluginDeps {
  runner?: CommandRunner;
}

export default async function registerGithubPlugin(api: RoomPluginApi, deps?: GithubPluginDeps) {
  const gh = new GhClient(deps?.runner);
  const store = new GithubStore(api);

  const settings = api.settings.define({
    extraRepos: {
      type: "string",
      label: "Extra repositories",
      description: 'Comma-separated "owner/repo" list to track in addition to repos discovered from Cloudroom projects.',
      experimental_schema: z.string().superRefine((val, ctx) => {
        const { invalid } = splitExtraRepos(val);
        if (invalid.length > 0) {
          ctx.addIssue({ code: "custom", message: `Use "owner/repo" for every entry. Invalid: ${invalid.join(", ")}` });
        }
      }),
      default: "",
    },
    defaultProject: {
      type: "string",
      label: "Default project",
      description: "Project ID used when spawning threads for repos without a linked Cloudroom project.",
      default: "",
    },
  });

  async function discoverRepos(): Promise<{ bindings: RepoBinding[]; invalidExtras: string[] }> {
    const byLower = new Map<string, RepoBinding>();
    try {
      const projects = await api.sdk.projects.list();
      for (const proj of projects) {
        const sources = proj.sources ?? [];
        const local = sources.find((s) => s.isDefault) ?? sources[0];
        if (!local?.path) continue;
        const slug = await gh.originRepo(local.path);
        if (slug && !byLower.has(slug.toLowerCase())) {
          byLower.set(slug.toLowerCase(), { repo: slug, projectId: proj.id });
        }
      }
    } catch (err) {
      api.log.warn(`github: project scan failed: ${String(err)}`);
    }

    const cfg = await settings.get();
    const { valid, invalid } = splitExtraRepos(String(cfg.extraRepos ?? ""));
    for (const slug of valid) {
      if (!byLower.has(slug.toLowerCase())) byLower.set(slug.toLowerCase(), { repo: slug, projectId: null });
    }
    return { bindings: [...byLower.values()], invalidExtras: invalid };
  }

  async function syncAll(): Promise<{ repos: number; items: number }> {
    const auth = await gh.probeAuth();
    if (auth.state !== "ready") throw new Error(auth.error ?? "GitHub CLI unavailable");
    const { bindings } = await discoverRepos();
    let total = 0;
    for (const b of bindings) {
      const items = await gh.fetchRepoItems(b.repo);
      store.replaceRepoItems(b.repo, items);
      total += items.length;
    }
    store.pruneExcept(bindings.map((b) => b.repo));
    await store.markSynced();
    api.realtime.publish("data-changed", { items: total });
    return { repos: bindings.length, items: total };
  }

  async function spawnForItem(kind: "issue" | "pr", repo: string, num: number): Promise<{ threadId: string }> {
    const { bindings } = await discoverRepos();
    const match = bindings.find((b) => b.repo.toLowerCase() === repo.toLowerCase());
    const cfg = await settings.get();
    const projectId = match?.projectId || String(cfg.defaultProject ?? "").trim() || null;
    if (!projectId) {
      throw new Error(`No Cloudroom project linked to ${repo}. Add a project with that origin remote, or set defaultProject.`);
    }
    const cached = store.findItem(repo, kind, num);
    const author = cached?.author ?? (kind === "issue" ? (await gh.getIssue(repo, num)).author : (await gh.getPull(repo, num)).author);
    const title = cached?.title ? `${kind === "pr" ? "Review " : ""}${repo}#${num}: ${cached.title}` : `${repo}#${num}`;
    const created = await api.sdk.threads.spawn({
      projectId,
      title: title.slice(0, 120),
      environment: { type: "project-default" },
      prompt: buildAgentPrompt(kind, repo, num, author),
    });
    const key = await store.addLink({ kind, repo, number: num, threadId: created.id, createdAt: new Date().toISOString() });
    api.realtime.publish("links-changed", { key });
    return { threadId: created.id };
  }

  api.background.service("sync", {
    async start(signal) {
      let failures = 0;
      while (!signal.aborted) {
        let waitMs = POLL_INTERVAL_MS;
        try {
          await syncAll();
          failures = 0;
        } catch (err) {
          if (!isGhMissingOrOffline(err)) throw err;
          failures += 1;
          waitMs = Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_CAP_MS);
          api.log.warn(`github sync retry in ${Math.round(waitMs / 1000)}s: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (signal.aborted) break;
        await new Promise<void>((done) => {
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            done();
          }, waitMs);
          const onAbort = () => {
            clearTimeout(timer);
            done();
          };
          signal.addEventListener("abort", onAbort, { once: true });
        });
      }
    },
  });

  const makeMention = (kind: "issue" | "pr") => ({
    id: kind,
    label: kind === "issue" ? "GitHub issues" : "GitHub pull requests",
    triggers: ["@", "#"] as Array<"@" | "#">,
    search({ query }: { query: string }) {
      return store
        .listItems({ kind, query })
        .slice(0, 20)
        .map((item) => ({
          id: `${item.repo}#${item.number}`,
          title: `${item.repo}#${item.number} ${item.title}`,
          subtitle: `${item.state.toLowerCase()} · @${item.author}`,
        }));
    },
    resolve(itemId: string) {
      const parts = itemId.split("#");
      if (parts.length !== 2) {
        throw new Error(`Invalid GitHub mention id: ${itemId}`);
      }
      const repoRes = repoSlugSchema.safeParse(parts[0]);
      const numRes = positiveIntSchema.safeParse(Number(parts[1]));
      if (!repoRes.success || !numRes.success || String(numRes.data) !== parts[1]) {
        throw new Error(`Invalid GitHub mention id: ${itemId}`);
      }
      const repo = repoRes.data;
      const num = numRes.data;
      const item = store.findItem(repo, kind, num);
      const author = item?.author ?? "unknown";
      return {
        context: buildAgentPrompt(kind, repo, num, author),
      };
    },
  });

  api.ui.registerMentionProvider(makeMention("issue"));
  api.ui.registerMentionProvider(makeMention("pr"));

  api.cli.register({
    name: "github",
    summary: "Browse tracked GitHub repos, issues, and PRs",
    commands: [
      { name: "repos", summary: "List tracked repositories", usage: "room-cli github repos" },
      { name: "issues", summary: "List cached open issues", usage: "room-cli github issues [owner/repo]" },
      { name: "prs", summary: "List cached open pull requests", usage: "room-cli github prs [owner/repo]" },
      { name: "sync", summary: "Refresh the cache from GitHub now", usage: "room-cli github sync" },
    ],
    async run(argv) {
      const [sub, repoArg, ...extra] = argv;
      if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
        return { exitCode: 0, stdout: `${CLI_HELP}\n` };
      }
      if (extra.length > 0) {
        return { exitCode: 1, stderr: `Unexpected arguments: ${extra.join(" ")}\n${CLI_HELP}\n` };
      }
      try {
        if (sub === "repos") {
          const { bindings, invalidExtras } = await discoverRepos();
          const stderr = invalidExtras.length > 0 ? `Ignored invalid extraRepos: ${invalidExtras.join(", ")}\n` : undefined;
          const stdout = bindings.length === 0 ? "No tracked repositories.\n" : `${bindings.map((b) => b.repo).join("\n")}\n`;
          return { exitCode: 0, stdout, ...(stderr ? { stderr } : {}) };
        }
        if (sub === "issues" || sub === "prs") {
          const items = store.listItems({ kind: sub === "issues" ? "issue" : "pr", state: "open", repo: repoArg });
          const lines = items.map((i) => `${i.repo}#${i.number}\t${i.title}\t(@${i.author})`);
          return { exitCode: 0, stdout: lines.length ? `${lines.join("\n")}\n` : "No cached items.\n" };
        }
        if (sub === "sync") {
          const res = await syncAll();
          return { exitCode: 0, stdout: `Synced ${res.items} items across ${res.repos} repos.\n` };
        }
        return { exitCode: 1, stderr: `Unknown subcommand "${sub}".\n${CLI_HELP}\n` };
      } catch (err) {
        return { exitCode: 1, stderr: `${err instanceof Error ? err.message : String(err)}\n` };
      }
    },
  });

  api.rpc.register(githubRpcContract, {
    async status() {
      const [auth, { bindings }, lastSyncedAt] = await Promise.all([
        gh.probeAuth(),
        discoverRepos(),
        store.lastSyncedAt(),
      ]);
      return {
        ghOk: auth.state === "ready",
        ghState: auth.state,
        ghError: auth.error,
        repos: bindings,
        lastSyncedAt,
      };
    },
    refresh: () => syncAll(),
    async listItems({ kind, repo, query, state, mine }) {
      const viewerLogin = mine ? await gh.viewerLogin().catch(() => undefined) : undefined;
      return { items: store.listItems({ kind, repo, query, state, viewerLogin }) };
    },
    viewer: async () => ({ login: await gh.viewerLogin() }),
    assignableUsers: async ({ repo }) => ({ users: await gh.listAssignable(repo) }),
    repositoryLabels: async ({ repo }) => ({ labels: await gh.listLabels(repo) }),
    async setIssueState({ repo, number, state }) {
      await gh.setIssueState(repo, number, state);
      store.updateField(repo, "issue", number, { state: state.toUpperCase() });
      api.realtime.publish("data-changed", {});
      return { ok: true as const };
    },
    async setAssignees({ repo, number, assignees }) {
      const updated = await gh.replaceAssignees(repo, number, assignees);
      store.updateField(repo, "issue", number, { assignees: updated });
      api.realtime.publish("data-changed", {});
      return { ok: true as const, assignees: updated };
    },
    async setLabels({ repo, number, labels }) {
      const updated = await gh.replaceLabels(repo, number, labels);
      store.updateField(repo, "issue", number, { labels: updated });
      api.realtime.publish("data-changed", {});
      return { ok: true as const, labels: updated };
    },
    getIssue: async ({ repo, number }) => ({ issue: await gh.getIssue(repo, number) }),
    getPull: async ({ repo, number }) => ({ pull: await gh.getPull(repo, number) }),
    async commentIssue({ repo, number, body }) {
      await gh.comment("issue", repo, number, body);
      return { ok: true as const };
    },
    async commentPull({ repo, number, body }) {
      await gh.comment("pr", repo, number, body);
      return { ok: true as const };
    },
    async createIssue({ repo, title, body }) {
      const created = await gh.createIssue(repo, title, body);
      api.realtime.publish("data-changed", {});
      return created;
    },
    startWork: ({ repo, number }) => spawnForItem("issue", repo, number),
    startReview: ({ repo, number }) => spawnForItem("pr", repo, number),
    listLinks: async () => ({ links: await store.listLinks() }),
    async pullThreads({ repos }) {
      const threads: Record<string, SourceThread> = {};
      for (const { repo, projectId } of repos) {
        if (!projectId) continue;
        const pulls = store.pullBranches(repo);
        if (!pulls.length) continue;
        // Omitting archived includes both active and archived threads in one project query. Newest only: this runs on
        // every sync, and loading all of a big project's threads (19,000+) would freeze the app.
        const candidates = await api.sdk.threads.list({ projectId, sort: "created", limit: 1000 }).catch((error) => {
          api.log.warn(`github: thread lookup for ${repo} failed: ${String(error)}`);
          return [];
        });
        for (const { number, branch, createdAt } of pulls) {
          const opened = Date.parse(createdAt);
          if (!Number.isFinite(opened)) continue;
          // Cloud threads have no local checkout. Their generated branches end in the
          // last four characters of the thread ID, or the full ID for a loop run.
          const suffix = /^(?:room|cloudroom)\/[^/]+-([a-z0-9]{4}|[a-z0-9]{10})$/.exec(branch)?.[1];
          const matches = candidates.filter((thread) => {
            if (thread.deletedAt != null || thread.createdAt > opened) return false;
            if (suffix && !thread.id.endsWith(suffix)) return false;
            if (thread.environmentBranchName) return thread.environmentBranchName === branch;
            return thread.executionTarget === "cloud" && suffix !== undefined;
          });
          if (matches.length !== 1) continue;
          const thread = matches[0]!;
          threads[`${repo}#${number}`] = {
            threadId: thread.id,
            title: thread.title?.trim() || thread.titleFallback?.trim() || thread.id,
            archived: thread.archivedAt != null,
          };
        }
      }
      return { threads };
    },
    async unarchiveThread({ threadId }) {
      await api.sdk.threads.unarchive({ threadId });
      return { ok: true as const };
    },
    async pullForThread({ threadId }) {
      const thread = await api.sdk.threads.get({ threadId }).catch(() => null);
      const environmentId = thread?.environmentId ?? null;

      const links = await store.listLinks();
      for (const list of Object.values(links)) {
        const hit = list.find((l) => l.kind === "pr" && l.threadId === threadId);
        if (hit) return { pull: { repo: hit.repo, number: hit.number, environmentId } };
      }

      if (!environmentId) return { pull: null };
      try {
        const prRes = await api.sdk.environments.pullRequest({ environmentId });
        if (prRes.outcome === "available") {
          const parsed = parsePullUrl(prRes.pullRequest.url);
          if (parsed) return { pull: { repo: parsed.repo, number: parsed.number, environmentId } };
        }
      } catch {
        // Fall through if environment PR lookup is unavailable
      }
      return { pull: null };
    },
  });
}
