import type {
  ILink,
  ILinkProvider,
  Terminal,
  UrlRegexProvider,
} from "ghostty-web";

export interface TerminalLinkTarget {
  source: "detected-url" | "osc8";
  uri: string;
}

interface TerminalLinkHandlers {
  onActivate: (target: TerminalLinkTarget) => void;
  onHover: (target: TerminalLinkTarget | null) => void;
}

interface RequestTerminalLinkOpenArgs {
  openLink: (uri: string) => void;
  requestConfirmation: (target: TerminalLinkTarget) => void;
  target: TerminalLinkTarget;
}

interface TerminalLinkDetectorHost {
  linkDetector?: {
    providers: ILinkProvider[];
    scannedRows: Set<number>;
    cacheLink(link: ILink): void;
    invalidateCache(): void;
    scanRow(row: number): Promise<void>;
  };
}

/** A link provider that keeps buffer reads until the terminal says they changed. */
export type CachedLinkProvider = ILinkProvider & { invalidate?: () => void };

export function routeTerminalLinks(
  provider: CachedLinkProvider,
  source: TerminalLinkTarget["source"],
  { onActivate, onHover }: TerminalLinkHandlers,
): CachedLinkProvider {
  // A link that was hovered may be plain text after a write or resize: forget it, so the
  // context menu doesn't offer it. ghostty reports the hover again on the next mouse move.
  let hovered = false;
  return {
    invalidate: () => {
      provider.invalidate?.();
      if (hovered) {
        hovered = false;
        onHover(null);
      }
    },
    provideLinks: (y, callback) =>
      provider.provideLinks(y, (links) =>
        callback(
          links?.map((link): ILink => ({
            ...link,
            activate: (event) => {
              if (event.button === 0) {
                onActivate({ source, uri: link.text });
              }
            },
            hover: (isHovered) => {
              hovered = isHovered;
              onHover(isHovered ? { source, uri: link.text } : null);
            },
          })),
        ),
      ),
  };
}

type BufferLine = NonNullable<
  ReturnType<Terminal["buffer"]["active"]["getLine"]>
>;

/**
 * ghostty finds URLs one row at a time, so a link that wraps opened cut off,
 * like agy's Google sign-in link on Windows (#2784). Find them in the whole
 * wrapped line instead, and map each back to its cells. Known limit: ghostty
 * 0.4.0 has no wrap flag for scrollback rows, so a link that starts there
 * still opens only its visible part.
 */
export function wrappedUrlLinks(
  terminal: Terminal,
  Urls: typeof UrlRegexProvider,
): CachedLinkProvider {
  // Each row read decodes the whole screen, so keep the screen's rows until a
  // write or resize. Scrollback rows have no wrap flag, so they aren't kept.
  const lines = new Map<number, BufferLine | undefined>();
  const read = (row: number) => {
    if (lines.has(row)) return lines.get(row);
    const buffer = terminal.buffer.active;
    const line = buffer.getLine(row);
    if (row >= buffer.length - terminal.rows) lines.set(row, line);
    return line;
  };
  return {
    invalidate: () => lines.clear(),
    provideLinks: (y, callback) => {
      let top = y;
      while (top > 0 && read(top)?.isWrapped) top--;
      const cells: ReturnType<BufferLine["getCell"]>[] = [];
      // The cell of each UTF-16 unit Urls matches on: an emoji is two units.
      const units: { x: number; y: number }[] = [];
      for (let row = top; ; row++) {
        const line = read(row);
        if (!line || (row > top && !line.isWrapped)) break;
        for (let x = 0; x < line.length; x++) {
          const cell = line.getCell(x);
          cells.push(cell);
          units.push({ x, y: row });
          if ((cell?.getCodepoint() ?? 0) > 0xffff) units.push({ x, y: row });
        }
      }
      const joined = { length: cells.length, getCell: (x: number) => cells[x] };
      new Urls({
        buffer: {
          active: { getLine: (row) => (row === 0 ? joined : undefined) },
        },
      }).provideLinks(0, (links) =>
        callback(
          links
            ?.map((link) => ({
              ...link,
              range: {
                start: units[link.range.start.x]!,
                end: units[link.range.end.x]!,
              },
            }))
            .filter(({ range }) => range.start.y <= y && range.end.y >= y),
        ),
      );
    },
  };
}

export function replaceTerminalLinkProviders(
  terminal: Terminal,
  providers: readonly CachedLinkProvider[],
): void {
  const detector = (terminal as unknown as TerminalLinkDetectorHost)
    .linkDetector;
  if (detector === undefined) {
    throw new Error("Terminal links can be routed only after it opens");
  }
  // ghostty forgets its links on write but not on resize, so a reflowed row
  // kept the link it had before (#2784).
  let generation = 0;
  const forget = detector.invalidateCache.bind(detector);
  detector.invalidateCache = () => {
    generation++;
    forget();
    for (const provider of providers) provider.invalidate?.();
  };
  // ghostty's own scan, but a write or resize during it drops its now-stale links.
  detector.scanRow = async (row) => {
    const started = generation;
    detector.scannedRows.add(row);
    const links: ILink[] = [];
    for (const provider of detector.providers) {
      const found = await new Promise<ILink[] | undefined>((resolve) =>
        provider.provideLinks(row, resolve),
      );
      if (found) links.push(...found);
    }
    if (started !== generation) return;
    for (const link of links) detector.cacheLink(link);
  };
  terminal.onResize(() => detector.invalidateCache());
  detector.providers.length = 0;
  for (const provider of providers) {
    terminal.registerLinkProvider(provider);
  }
}

export function requestTerminalLinkOpen({
  openLink,
  requestConfirmation,
  target,
}: RequestTerminalLinkOpenArgs): void {
  if (target.source === "osc8") {
    requestConfirmation(target);
    return;
  }
  openLink(target.uri);
}
