interface BuildDevWebSocketUrlArgs {
  path: string;
}

function resolveBrowserHostDevWebSocketBaseUrl(
  serverPort: number,
  appPort: number,
): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";

  if (
    window.location.protocol === "https:" ||
    window.location.port !== String(appPort)
  ) {
    return `${protocol}//${window.location.host}/ws`;
  }

  const hostname =
    window.location.hostname === "localhost"
      ? "127.0.0.1"
      : window.location.hostname;
  return `${protocol}//${hostname}:${serverPort}/ws`;
}

function resolveDevWebSocketBaseUrl(): string | undefined {
  if (
    typeof __ROOM_DEV_WS_BROWSER_HOST_PORT__ === "number" &&
    typeof __ROOM_DEV_APP_BROWSER_HOST_PORT__ === "number"
  ) {
    return resolveBrowserHostDevWebSocketBaseUrl(
      __ROOM_DEV_WS_BROWSER_HOST_PORT__,
      __ROOM_DEV_APP_BROWSER_HOST_PORT__,
    );
  }

  return undefined;
}

export function buildDevWebSocketUrl(
  args: BuildDevWebSocketUrlArgs,
): string | undefined {
  const baseUrl = resolveDevWebSocketBaseUrl();
  if (baseUrl === undefined) {
    return undefined;
  }

  const url = new URL(baseUrl);
  url.pathname = args.path;
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function buildBrowserWebSocketUrl(path: string): string {
  const devUrl = buildDevWebSocketUrl({ path });
  if (devUrl !== undefined) {
    return devUrl;
  }

  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const url = new URL(`${protocol}//${window.location.host}`);
  url.pathname = path;
  return url.toString();
}
