/**
 * In development the socket skips Vite's proxy and goes straight to the server, but only when the page is really open
 * on Vite's own port. Behind a share link, https or local Cloud, only the page's host reaches us.
 */
function socketHost({ host, hostname, port, protocol }: Location): string {
  const isDirect =
    typeof __ROOM_DEV_WS_BROWSER_HOST_PORT__ !== "undefined" &&
    typeof __ROOM_DEV_APP_BROWSER_HOST_PORT__ !== "undefined" &&
    protocol === "http:" &&
    port === String(__ROOM_DEV_APP_BROWSER_HOST_PORT__);
  if (!isDirect) return host;
  // 127.0.0.1 is the server origin the desktop app trusts.
  const server = hostname === "localhost" ? "127.0.0.1" : hostname;
  return `${server}:${__ROOM_DEV_WS_BROWSER_HOST_PORT__}`;
}

export function buildBrowserWebSocketUrl(path: string): string {
  const { location } = window;
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  const url = new URL(`${scheme}://${socketHost(location)}`);
  // Set on its own, so `?` or `#` in it can't change the address.
  url.pathname = path;
  return url.href;
}
