const CLOUDFLARE_COOKIE_NAMES = new Set([
  "__cf_bm",
  "__cflb",
  "__cfruid",
  "__cfseq",
  "__cfwaitingroom",
  "_cfuvid",
  "cf_clearance",
  "cf_ob_info",
  "cf_use_ob",
]);

const CHATGPT_EXACT_HOSTS = new Set([
  "chatgpt.com",
  "chat.openai.com",
  "chatgpt-staging.com",
]);

const CHATGPT_SUFFIX_HOSTS = [".chatgpt.com", ".chatgpt-staging.com"] as const;

export interface ChatGptFetchArgs {
  url: string;
  init: (headers: Headers) => RequestInit;
}

function isChatGptHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    if (CHATGPT_EXACT_HOSTS.has(parsed.host)) return true;
    return CHATGPT_SUFFIX_HOSTS.some((suffix) => parsed.host.endsWith(suffix));
  } catch {
    return false;
  }
}

function isAllowedCfCookie(name: string): boolean {
  return CLOUDFLARE_COOKIE_NAMES.has(name) || name.startsWith("cf_chl_");
}

function extractSetCookieEntries(headers: Headers): string[] {
  const fromApi =
    typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
  const rawList =
    fromApi.length > 0
      ? fromApi
      : headers.get("set-cookie")
        ? [headers.get("set-cookie")!]
        : [];

  const entries: string[] = [];
  for (const raw of rawList) {
    for (const part of raw.split(/,(?=\s*[^;,=\s]+=[^;,]*)/u)) {
      const trimmed = part.trim();
      if (trimmed.length > 0) entries.push(trimmed);
    }
  }
  return entries;
}

class CloudflareCookieJar {
  private readonly cookies = new Map<string, string>();

  absorb(url: string, headers: Headers): void {
    if (!isChatGptHttpsUrl(url)) return;
    for (const entry of extractSetCookieEntries(headers)) {
      const pair = entry.split(";", 1)[0]?.trim();
      if (!pair) continue;
      const eqIdx = pair.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = pair.slice(0, eqIdx).trim();
      if (isAllowedCfCookie(name)) {
        this.cookies.set(name, pair);
      }
    }
  }

  headerFor(url: string): string | null {
    if (!isChatGptHttpsUrl(url) || this.cookies.size === 0) return null;
    return Array.from(this.cookies.values()).join("; ");
  }

  clear(): void {
    this.cookies.clear();
  }
}

const defaultCookieJar = new CloudflareCookieJar();

export function isCloudflareChallenge(response: Response): boolean {
  return (
    response.status === 403 &&
    response.headers.get("cf-mitigated")?.toLowerCase() === "challenge"
  );
}

export async function fetchChatGpt(args: ChatGptFetchArgs): Promise<Response> {
  const sendOnce = async (): Promise<Response> => {
    const cfHeaders = new Headers();
    const cookieHeader = defaultCookieJar.headerFor(args.url);
    if (cookieHeader) cfHeaders.set("Cookie", cookieHeader);
    const response = await fetch(args.url, args.init(cfHeaders));
    defaultCookieJar.absorb(args.url, response.headers);
    return response;
  };

  const first = await sendOnce();
  return isCloudflareChallenge(first) ? sendOnce() : first;
}

export function resetChatGptCloudflareCookiesForTests(): void {
  defaultCookieJar.clear();
}
