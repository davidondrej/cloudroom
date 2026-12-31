const LOOPBACK_IPV4 = /^127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/u;

const parseUrl = (url: string): URL | null =>
  URL.canParse(url) ? new URL(url) : null;

const bareHostname = (hostname: string): string =>
  hostname
    .toLowerCase()
    .replace(/^\[(.*)\]$/u, "$1")
    .replace(/\.$/u, "");

export function isLoopbackHostname(hostname: string): boolean {
  const host = bareHostname(hostname);
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    LOOPBACK_IPV4.test(host)
  );
}

/** True when only the machine that serves the page can open it. */
export function isLocalOnlyUrl(url: string): boolean {
  const hostname = parseUrl(url)?.hostname;
  if (!hostname) return false;
  const host = bareHostname(hostname);
  return (
    isLoopbackHostname(host) ||
    host === "0.0.0.0" ||
    host === "::" ||
    // `::ffff:127.0.0.1`, the way the URL parser writes it.
    /^::ffff:7f[\da-f]{2}:[\da-f]{1,4}$/u.test(host)
  );
}

/** A sandbox preview link opens only on the paired computer (#141). */
export const isCloudPreviewUrl = (url: string): boolean =>
  /^p\d+-[\da-f]{8}\.localhost$/u.test(parseUrl(url)?.hostname ?? "");

/** A sandbox preview link the way the agent in that sandbox knows it: `http://localhost:5173/about`. */
export const sandboxPreviewAddress = (url: string): string =>
  url.replace(
    /^https?:\/\/p(\d+)-[\da-f]{8}\.localhost(?::\d+)?/u,
    "http://localhost:$1",
  );

/** Root addresses only: a site goes online whole, so a link to one page of it doesn't count. */
const LOCAL_ROOT_LINK =
  /https?:\/\/(?:(?:[\w-]+\.)*localhost|127\.0\.0\.1):\d+(?!\d|\/[\w~@%-]|\/?[?#][\w/])/giu;

/** Links inside code aren't links in the rendered reply. Only an equally long run of
 *  backticks closes one. Inline code stays on its line, an unclosed fence runs to the end. */
const withoutCode = (text: string): string =>
  text.replace(
    /(?<!`)(`+)(?!`)(?:(?:(?<=```)[^]*?|.*?)(?<!`)\1(?!`)|(?<=```)[^]*)/gu,
    "",
  );

export function localPages(text = "", cloud?: boolean): string[] {
  const pages = new Set(withoutCode(text).match(LOCAL_ROOT_LINK));
  return [...pages]
    .filter(
      (url) =>
        URL.canParse(url) &&
        (cloud === undefined || isCloudPreviewUrl(url) === cloud),
    )
    .slice(0, 5);
}

/** A site on Cloudroom Hosting, by its root address, without a slash at the end. */
const HOSTED_ROOT_LINK =
  /https:\/\/[a-z\d-]+\.cloudroom\.page(?![\w-]|:\d|\.\w|\/[\w~@%-]|\/?[?#][\w/])/gu;

export const hostedPages = (text = ""): string[] =>
  text.includes(".cloudroom.page")
    ? [...new Set(withoutCode(text).match(HOSTED_ROOT_LINK))]
    : [];

/** Private, link-local, carrier, benchmark, multicast and reserved ranges. */
const PRIVATE_IPV4_RANGES: [network: string, bits: number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
];

const ipv4Number = (address: string): number =>
  address.split(".").reduce((sum, octet) => sum * 256 + Number(octet), 0);

const isPrivateIpv4 = (address: string): boolean =>
  PRIVATE_IPV4_RANGES.some(([network, bits]) => {
    const size = 2 ** (32 - bits);
    const start = ipv4Number(network);
    const value = ipv4Number(address);
    return value >= start && value < start + size;
  });

/** The scheme for an address typed without one, or null when it isn't safe to guess. */
function guessScheme(address: string): "http" | "https" | null {
  const [, host] =
    /^(\[[^\]]+\]|[a-z\d-]+(?:\.[a-z\d-]+)*)(?::\d+)?(?:[/?#]|$)/iu.exec(
      address,
    ) ?? [];
  if (!host) return null;
  const parsed = parseUrl(`https://${address}`)?.hostname;
  if (!parsed) return null;
  // `0x7f.1` and `2130706433` become another host: what you typed must be the host you get.
  // An IPv6 address has several spellings, but only a loopback one is opened.
  const isIpv6 = host.startsWith("[");
  if (!isIpv6 && parsed !== host.toLowerCase()) return null;
  if (isLoopbackHostname(parsed)) return "http";
  if (isIpv6 || !parsed.includes(".") || parsed.endsWith(".local")) return null;
  const isIpv4 = /^[\d.]+$/u.test(parsed);
  return isIpv4 && isPrivateIpv4(parsed) ? null : "https";
}

/** What the address bar opens: an address, or a web search for anything else. */
export function resolveBrowserAddressInput(rawInput: string): string | null {
  const typed = rawInput.trim();
  if (typed === "") return null;
  if (!/\s/u.test(typed)) {
    if (/^https?:\/\//iu.test(typed) && URL.canParse(typed)) return typed;
    const scheme = guessScheme(typed);
    if (scheme) return `${scheme}://${typed}`;
  }
  return `https://www.google.com/search?q=${encodeURIComponent(typed)}`;
}

/** Plain HTTP is only a risk when the page comes over a network, so not on localhost. */
export function getBrowserUrlSecurity(
  url: string,
): "none" | "secure" | "insecure" {
  const protocol = parseUrl(url)?.protocol;
  if (protocol === "https:") return "secure";
  return protocol === "http:" && !isLocalOnlyUrl(url) ? "insecure" : "none";
}

export const getBrowserUrlHost = (url: string): string =>
  parseUrl(url)?.host ?? url;
