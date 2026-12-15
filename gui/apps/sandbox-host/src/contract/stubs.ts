// Valid replies for account features sandbox-host leaves out (design decision 4). The shapes copy the hosted
// website's replies, recorded with app v200 (research Q9).

type Stub = (
  action: string | undefined,
  input: Record<string, unknown>,
) => unknown;

/** Paths the app and its Mac helper authenticate with the VM Core token instead of the sandbox token:
 *  `onboarding` (status-previews.ts reportOnboarding) and `previews` (the preview helper's Core.prepare). */
export const VM_TOKEN_PATHS = new Set(["onboarding", "previews"]);

const now = () => new Date().toISOString();

export const STUBS: Record<string, Stub> = {
  environment: () => ({
    variables: [],
    setup: "",
    repos: [],
    mcp: [],
    repoSync: [],
    commitEmail: "",
    commitSigning: { enabled: false },
    envId: null,
    envName: "Default",
    githubAccountId: null,
  }),
  automations: (action) =>
    action === "list"
      ? { automations: [] }
      : action === "env"
        ? { updated: 0 }
        : { ok: true },
  org: () => ({ member: false }),
  snippets: () => ({ snippets: [] }),
  invites: () => ({ invites: [] }),
  vps: () => ({
    connected: false,
    state: null,
    name: null,
    useForCloud: true,
    fallback: true,
    health: null,
    busy: null,
    critical: null,
  }),
  "auto-delete": () => ({ threads: [] }),
  events: () => ({ saved: 0 }),
  "setup-events": () => ({ ok: true }),
  active: () => ({ ok: true, minutes: true }),
  // Confirms the milestones the app reports, so it stops reporting them (status-previews.ts reportOnboarding).
  onboarding: (_action, input) => ({
    macConnectedAt: now(),
    projectSelectedAt: input.projectSelected === true ? now() : null,
    firstMessageAt: input.firstMessage ? now() : null,
  }),
  "bug-reports": () => ({ ok: true }),
  // A corner-card event ({corner, key, event}) gets ok:false, "not recorded", so the app does not show the card.
  popups: (_action, input) =>
    typeof input.corner === "string"
      ? { ok: false }
      : {
          closed: [],
          shown_at: null,
          credits: false,
          cards: [],
          corner: [],
        },
  "project-shares": () => ({
    shares: [],
    invites: [],
    hidden: [],
    taken: [],
    taken_at: {},
    recheck_ms: 1_800_000,
    focus_ms: 600_000,
  }),
  projects: () => ({ saved: 0 }),
  leaderboard: () => ({ available: false }),
  referrals: () => ({ available: false, joined: false, link: null }),
  gitlab: () => ({
    available: false,
    login: null,
    expired: false,
    waiting: false,
  }),
  antigravity: () => ({
    connected: false,
    catalog: null,
    email: null,
    refreshDue: false,
  }),
  "codex-accounts": () => ({ selected: null, accounts: [] }),
  "thread-access": () => ({ level: "full" }),
  "thread-title": () => ({ rename: false }),
  "skill-rank": () => ({ bottom: false }),
  uncensored: () => ({
    eligible: false,
    accepted: false,
    acceptedAt: null,
    models: [],
  }),
  previews: () => ({}),
  "mac-reviews": () => ({}),
};
