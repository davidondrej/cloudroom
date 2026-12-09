import { existsSync } from "node:fs";
import { gitlabRepository } from "@cloudroom/domain";
import { ApiError } from "../../errors.js";
import { z } from "zod";
import { createRemoteProject, getProject, listProjectSourcesByProjectIds, listPublicProjects, setProjectGithubRepo, setProjectHidden, type ProjectRow } from "@cloudroom/db";
import type { AppDeps } from "../../types.js";
import { CloudroomError } from "./client.js";
import { cloudroom } from "./commands.js";
import { localRepos, type LocalRepo } from "./local-repos.js";
import { githubRepository, ownFolders } from "./project-copy.js";
import { macGithubToken } from "./sandboxes.js";

/** A repo the user works on that is not a Cloudroom project yet: a Git folder on this Mac, or an `owner/name` GitHub repo.
 *  A Mac folder cloned from GitHub carries its `owner/name` too, so a pasted link to it picks the folder. */
export type RepoSuggestion =
  | { source: "mac"; name: string; path: string; updatedAt: number; repo?: string }
  | { source: "github"; name: string; repo: string; updatedAt: number | null };

/** A GitHub repo by its ID, which survives renames and transfers, and its `owner/name`. The ID is null when GitHub can't tell. */
type GithubRepo = { id: number | null; repo: string };

const LIMIT = 20;
const repoSchema = z.object({ id: z.number(), full_name: z.string() });
const listSchema = z.array(repoSchema.extend({ pushed_at: z.string().nullable() }));
/** `owner/name` in lower case, so SSH, HTTPS, and `.git` remotes of one repo match. */
const repoName = (remote: string | null) => githubRepository(remote)?.slice("https://github.com/".length).replace(/\.git$/, "").toLowerCase() ?? null;

/** GitHub's answers by `owner/name` or `#id`, kept until the app restarts. Network failures are asked again next time. */
const known = new Map<string, Promise<GithubRepo | null>>();
function lookup(key: string, token: string | null): Promise<GithubRepo | null> {
  const cached = known.get(key);
  if (cached) return cached;
  const path = key.startsWith("#") ? `repositories/${key.slice(1)}` : `repos/${key}`;
  const found = fetch(`https://api.github.com/${path}`, {
    headers: { Accept: "application/vnd.github+json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(10_000),
  }).then(async (response) => {
    if (response.status === 404) return null;
    const repo = repoSchema.parse(await response.json());
    return { id: repo.id, repo: repo.full_name };
  }).catch(() => { known.delete(key); return null; });
  known.set(key, found);
  return found;
}

/** The account's repos, newest push first. This Mac's `gh` login answers with push times; otherwise the website's GitHub login does.
 *  One page of 100, like the website's list. Older repos are added by pasting `owner/name` in the picker. */
async function githubRepos(deps: AppDeps, token: string | null): Promise<{ connected: boolean; repos: (GithubRepo & { updatedAt: number | null })[] }> {
  if (token) {
    const response = await fetch("https://api.github.com/user/repos?sort=pushed&per_page=100", {
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    const list = response?.ok ? listSchema.safeParse(await response.json().catch(() => null)) : null;
    if (list?.success) return { connected: true, repos: list.data.map((repo) => ({ id: repo.id, repo: repo.full_name, updatedAt: repo.pushed_at ? Date.parse(repo.pushed_at) : null })) };
  }
  const view = await cloudroom(deps).sandboxes.environment({ action: "githubRepos" }).catch(() => null);
  const names = view?.available ?? [];
  return { connected: Boolean(token) || names.length > 0, repos: names.map((repo) => ({ id: view?.ids?.[repo] ?? null, repo, updatedAt: view?.pushed?.[repo] ?? null })) };
}

/** The project's GitHub repo. The first answer saves its ID. A rename or transfer saves the new name, so clones never rely on GitHub's redirect from the old one.
 *  A project with a folder on this computer follows that folder's origin instead (projectRemote), so it is only looked up by name: after a
 *  split, its ID names the renamed old repo, not the one now at that name (#2548). */
async function projectRepo(deps: AppDeps, project: ProjectRow, token: string | null): Promise<GithubRepo | null> {
  const name = repoName(project.gitRemoteUrl);
  if (!project.gitRemoteUrl || !name) return null;
  if (ownFolders(deps, project.id).some((path) => existsSync(path))) return (await lookup(name, token)) ?? { id: null, repo: name };
  const repo = await lookup(project.githubRepoId ? `#${project.githubRepoId}` : name, token);
  if (!repo?.id) return { id: project.githubRepoId, repo: name };
  if (repo.id !== project.githubRepoId || repo.repo.toLowerCase() !== name) {
    const gitRemoteUrl = project.gitRemoteUrl.replace(/[\w.-]+\/[\w.-]+?(\.git)?\/?$/, (_, git: string | undefined) => `${repo.repo}${git ?? ""}`);
    setProjectGithubRepo(deps.db, deps.hub, project.id, { githubRepoId: repo.id, gitRemoteUrl }, project.gitRemoteUrl);
  }
  return repo;
}

/** Matches repos by GitHub ID, and by name when an ID is unknown. */
function matcher(repos: (GithubRepo | null)[]) {
  const ids = new Set(repos.map((repo) => repo?.id));
  const names = new Set(repos.map((repo) => repo?.repo.toLowerCase()));
  return (repo: GithubRepo | null) => Boolean(repo && ((repo.id && ids.has(repo.id)) || names.has(repo.repo.toLowerCase())));
}

const macSuggestion = ({ name, path, updatedAt, remote }: LocalRepo): RepoSuggestion => {
  const repo = repoName(remote);
  return { source: "mac", name, path, updatedAt, ...(repo ? { repo } : {}) };
};
/** Lower-cased folders that projects already use. */
const projectPaths = (deps: AppDeps, projects: ProjectRow[]) =>
  new Set(listProjectSourcesByProjectIds(deps.db, projects.map((project) => project.id)).map((source) => source.path.toLowerCase()));

/** Only this Mac's repos, with no network calls, so the picker shows them while GitHub answers.
 *  Matches projects by folder and remote `owner/name`; the full answer also catches renamed repos. */
export async function macRepoSuggestions(deps: AppDeps): Promise<{ repos: RepoSuggestion[] }> {
  const projects = listPublicProjects(deps.db);
  const paths = projectPaths(deps, projects);
  const remoteKey = (url:string|null) => gitlabRepository(url)?.toLowerCase() ?? repoName(url);
  const names = new Set(projects.map((project) => remoteKey(project.gitRemoteUrl)).filter(Boolean));
  const mac = await localRepos(LIMIT * 2);
  return { repos: mac.filter((repo) => !paths.has(repo.path.toLowerCase()) && !names.has(remoteKey(repo.remote))).slice(0, LIMIT).map(macSuggestion) };
}

/** Recently updated repos on this Mac and GitHub that no project uses yet. A repo on both shows once, as the Mac folder, since it needs no clone.
 *  Every listed GitHub repo comes back, so the picker's search finds older ones; the picker itself shows only the newest few. */
export async function repoSuggestions(deps: AppDeps): Promise<{ githubConnected: boolean; repos: RepoSuggestion[] }> {
  const token = await macGithubToken() || null;
  const [mac, github] = await Promise.all([localRepos(LIMIT * 2), githubRepos(deps, token)]);
  for (const repo of github.repos) if (repo.id) known.set(repo.repo.toLowerCase(), Promise.resolve(repo)).set(`#${repo.id}`, Promise.resolve(repo));
  const projects = listPublicProjects(deps.db);
  const paths = projectPaths(deps, projects);
  const macRemote = (remote: string | null) => {
    const name = repoName(remote);
    return name ? lookup(name, token).then((repo) => repo ?? { id: null, repo: name }) : null;
  };
  const [used, onMac] = await Promise.all([
    Promise.all(projects.map((project) => projectRepo(deps, project, token))),
    Promise.all(mac.map((repo) => macRemote(repo.remote))),
  ]);
  const isUsed = matcher(used), isOnMac = matcher(onMac);
  const labs = new Set(projects.map(p=>gitlabRepository(p.gitRemoteUrl)?.toLowerCase()).filter(Boolean));
  const macRepos = mac.filter((repo, index) => !paths.has(repo.path.toLowerCase()) && !labs.has(gitlabRepository(repo.remote)?.toLowerCase() ?? "") && !isUsed(onMac[index] ?? null));
  const githubOnly = github.repos.filter((repo) => !isUsed(repo) && !isOnMac(repo));
  return {
    githubConnected: github.connected,
    repos: [
      ...macRepos.slice(0, LIMIT).map(macSuggestion),
      ...githubOnly.map(({ repo, updatedAt }) => ({ source: "github" as const, name: repo.split("/")[1] ?? repo, repo, updatedAt })),
    ],
  };
}

/** Makes a GitHub repo a project right away, with no clone. Each machine or sandbox clones it when a thread there first needs it.
 *  Returns the existing project if one already uses the repo, and shows it again if it was hidden.
 *  `verify` (a repo typed in the picker) first checks that this Mac's GitHub login, or else the website's, can read it. */
export async function addGithubRepo(deps: AppDeps, repo: string, verify = false): Promise<{ projectId: string }> {
  const token = await macGithubToken() || null;
  const found = await lookup(repo.toLowerCase(), token);
  const isRepo = matcher([found ?? { id: null, repo }]);
  const projects = listPublicProjects(deps.db, "all");
  const existing = projects[(await Promise.all(projects.map((project) => projectRepo(deps, project, token)))).findIndex(isRepo)];
  if (existing) {
    if (existing.hiddenAt !== null) setProjectHidden(deps.db, deps.hub, existing.id, false);
    return { projectId: existing.id };
  }
  // The website answers 400 when its GitHub login can't find the repo; any other failure means nobody could check it.
  if (verify && !found) await cloudroom(deps).sandboxes.environment({ action: "githubBranches", repo }).catch((error: unknown) => {
    throw new ApiError(409, "no_repo_access", error instanceof CloudroomError && error.status === 400 ? error.message
      : `Couldn't find ${repo} on GitHub. Check the name, or connect GitHub in Cloud settings to add a private repo.`);
  });
  const name = found?.repo ?? repo;
  return { projectId: createRemoteProject(deps.db, deps.hub, { name: name.split("/")[1] ?? name, gitRemoteUrl: `https://github.com/${name}.git`, ...(found?.id ? { githubRepoId: found.id } : {}) }).id };
}

export async function addGitlabRepo(
  deps: AppDeps,
  remote: string,
): Promise<{ projectId: string }> {
  const repository = gitlabRepository(remote);
  if (!repository)
    throw new ApiError(400, "invalid_repo", "Paste a GitLab.com project URL.");
  const access = await cloudroom(deps).sandboxes.gitlabCheck(repository);
  if (!access.accessible) throw new ApiError(409, "no_repo_access", "Check the GitLab project URL and connect an account that can read it in Cloud settings.");
  const existing = listPublicProjects(deps.db, "all").find(
    (p) =>
      gitlabRepository(p.gitRemoteUrl)?.toLowerCase() ===
      repository.toLowerCase(),
  );
  if (existing) {
    setProjectHidden(deps.db, deps.hub, existing.id, false);
    return { projectId: existing.id };
  }
  const project = createRemoteProject(deps.db, deps.hub, {
    name: repository.split("/").at(-1)!,
    gitRemoteUrl: repository + ".git",
  });
  return { projectId: project.id };
}

const branchListSchema = z.array(z.object({ name: z.string() }));
const BRANCH_PAGES = 10;

/** Remote branches for the Cloud picker, using the connected account for that host. */
export async function projectBranches(projectId: string, deps: AppDeps): Promise<{ defaultBranch: string | null; branches: string[] }> {
  const remote = getProject(deps.db, projectId)?.gitRemoteUrl ?? null;
  const lab = gitlabRepository(remote);
  if (lab) return cloudroom(deps).sandboxes.gitlabBranches(lab);
  const repo = githubRepository(remote)?.replace(/\.git$/, "");
  if (!repo) return { defaultBranch: null, branches: [] };
  const token = await macGithubToken();
  const read = (path: string) => fetch(repo.replace("https://github.com/", "https://api.github.com/repos/") + path, {
    headers: { Accept: "application/vnd.github+json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(10_000),
  }).then((response) => response.ok ? response.json().catch(() => null) : null, () => null);
  const listBranches = async () => {
    const names: string[] = [];
    for (let page = 1; page <= BRANCH_PAGES; page++) {
      const list = branchListSchema.safeParse(await read(`/branches?per_page=100&page=${page}`));
      if (!list.success) break;
      names.push(...list.data.map((branch) => branch.name));
      if (list.data.length < 100) break;
    }
    return names;
  };
  const [info, branches] = await Promise.all([read(""), listBranches()]);
  const defaultBranch = z.object({ default_branch: z.string() }).safeParse(info);
  return { defaultBranch: defaultBranch.success ? defaultBranch.data.default_branch : null, branches };
}
