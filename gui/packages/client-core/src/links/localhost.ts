export const REWRITE_LOCALHOST_LINKS_STORAGE_KEY = "room.rewriteLocalhostLinks";
export const REWRITE_LOCALHOST_LINKS_DEFAULT = true;

/** Lets a localhost link work when the page was opened from another device. Not in the desktop app, which is open at
 *  127.0.0.1: a server that only listens on ::1, like plain Vite on a Mac, doesn't answer there. Not on cloudroom.run,
 *  which has no other ports: there, a tap in a thread opens the server's own link (`openServerLink`). */
export function rewriteLocalhostLinkHref(args: {
  enabled: boolean;
  href: string | undefined;
  currentHostname: string | undefined;
}): string | undefined {
  const { currentHostname, enabled, href } = args;
  if (!enabled || !currentHostname || !href || !URL.canParse(href)) return href;
  const url = new URL(href);
  const isWeb = url.protocol === "http:" || url.protocol === "https:";
  const isLocal = ["localhost", "127.0.0.1"].includes(url.hostname);
  if (
    !isWeb ||
    !isLocal ||
    currentHostname === "127.0.0.1" ||
    currentHostname.endsWith(".cloudroom.run")
  )
    return href;
  url.hostname = currentHostname;
  return url.href;
}
