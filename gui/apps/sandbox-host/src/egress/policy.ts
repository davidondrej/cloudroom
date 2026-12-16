// Which sites a sandbox may reach: a baseline every user gets, plus each user's own extra domains.
import { join } from "node:path";
import { HttpError } from "../http.js";
import { readJson, writeJson } from "../state.js";
import type { User } from "../users.js";

export const BASELINE = [
  "api.anthropic.com",
  "claude.ai",
  "claude.com",
  "platform.claude.com",
  "sso.claude.com",
  "downloads.claude.ai",
  "mcp-proxy.anthropic.com",
  "storage.googleapis.com",
  "registry.npmjs.org",
  "github.com",
  "api.github.com",
  "raw.githubusercontent.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "pypi.org",
  "files.pythonhosted.org",
  "nodejs.org",
  "api.openai.com",
  "auth.openai.com",
  "chatgpt.com",
];

export const PATTERN =
  /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const MAX_BASELINE = 500;
export const MAX_EXTRA_DOMAINS = 100;

/** Exact, or "*.x.y" for any subdomain of x.y (not x.y itself). */
export function matches(pattern: string, host: string): boolean {
  if (!pattern.startsWith("*.")) return pattern === host;
  const suffix = pattern.slice(1);
  return host.length > suffix.length && host.endsWith(suffix);
}

/** One per line or comma, trimmed, lowercased, deduplicated. Throws HttpError 400 naming a bad one. */
export function parseDomains(text: string): string[] {
  const seen = new Set<string>();
  for (const part of text.split(/[\n,]/)) {
    const domain = part.trim().toLowerCase();
    if (!domain) continue;
    if (!PATTERN.test(domain)) {
      throw new HttpError(
        400,
        `"${domain.slice(0, 80)}" is not a site name. Use names like example.com or *.example.com.`,
      );
    }
    seen.add(domain);
  }
  return [...seen];
}

type Stored = { version: 1; baseline: string[] };

export class Policy {
  private list: string[] = [...BASELINE];

  constructor(private readonly dataDir: string) {}

  private get path() {
    return join(this.dataDir, "policy.json");
  }

  async load(): Promise<void> {
    const stored = await readJson<Stored>(this.path);
    this.list = stored ? stored.baseline : [...BASELINE];
  }

  baseline(): string[] {
    return [...this.list];
  }

  async setBaseline(list: string[]): Promise<void> {
    if (list.length > MAX_BASELINE) {
      throw new HttpError(400, `At most ${MAX_BASELINE} sites.`);
    }
    for (const each of list) {
      if (!PATTERN.test(each)) {
        throw new HttpError(400, `"${each.slice(0, 80)}" is not a site name.`);
      }
    }
    this.list = [...list];
    await writeJson(this.path, {
      version: 1,
      baseline: this.list,
    } satisfies Stored);
  }

  /** The baseline, the user's own extras, and the sites staff opened to the tailnet for them. */
  allowed(user: User, host: string): boolean {
    return (
      this.list.some((each) => matches(each, host)) ||
      user.extraDomains.some((each) => matches(each, host)) ||
      this.allowedTailnet(user, host)
    );
  }

  /** Only a site staff put on the user's tailnet list may resolve into the tailnet. The baseline, the user's
   *  own list and the Allow button never open it: an attacker's domain could otherwise point at the tailnet. */
  allowedTailnet(user: User, host: string): boolean {
    return user.tailnetDomains.some((each) => matches(each, host));
  }
}
