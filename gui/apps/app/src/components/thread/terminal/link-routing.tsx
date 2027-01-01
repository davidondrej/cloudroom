import type { ILink, ILinkProvider, Terminal, UrlRegexProvider } from "ghostty-web";
import { Button } from "@cloudroom/shared-ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@cloudroom/shared-ui/dialog";

export interface TerminalLinkTarget {
  source: "detected-url" | "osc8";
  uri: string;
}

/** A link provider that keeps buffer reads until the terminal says they changed. */
export type CachedLinkProvider = ILinkProvider & { invalidate?: () => void };

export function routeTerminalLinks(
  provider: CachedLinkProvider,
  source: TerminalLinkTarget["source"],
  { onActivate, onHover }: { onActivate: (target: TerminalLinkTarget) => void; onHover: (target: TerminalLinkTarget | null) => void },
): CachedLinkProvider {
  // A link that was hovered may be plain text after a write or resize: forget it, so the
  // context menu doesn't offer it. ghostty reports the hover again on the next mouse move.
  let hovering = false;
  return {
    invalidate() {
      provider.invalidate?.();
      if (hovering) {
        hovering = false;
        onHover(null);
      }
    },
    provideLinks(y, done) {
      provider.provideLinks(y, (found) =>
        done(
          found?.map((entry): ILink => ({
            ...entry,
            activate: (ev) => {
              if (ev.button === 0) onActivate({ source, uri: entry.text });
            },
            hover: (over) => {
              hovering = over;
              onHover(over ? { source, uri: entry.text } : null);
            },
          })),
        ),
      );
    },
  };
}

type ActiveBufferLine = NonNullable<ReturnType<Terminal["buffer"]["active"]["getLine"]>>;

/**
 * ghostty finds URLs one row at a time, so a link that wraps opened cut off,
 * like agy's Google sign-in link on Windows (#2784). Find them in the whole
 * wrapped line instead, and map each back to its cells. Known limit: ghostty
 * 0.4.0 has no wrap flag for scrollback rows, so a link that starts there
 * still opens only its visible part.
 */
export function wrappedUrlLinks(terminal: Terminal, UrlProviderCtor: typeof UrlRegexProvider): CachedLinkProvider {
  // Each row read decodes the whole screen, so keep the screen's rows until a
  // write or resize. Scrollback rows have no wrap flag, so they aren't kept.
  const screenRows = new Map<number, ActiveBufferLine | undefined>();
  const readRow = (row: number) => {
    if (screenRows.has(row)) return screenRows.get(row);
    const active = terminal.buffer.active;
    const line = active.getLine(row);
    if (row >= active.length - terminal.rows) screenRows.set(row, line);
    return line;
  };

  return {
    invalidate: () => screenRows.clear(),
    provideLinks(y, done) {
      let startRow = y;
      while (startRow > 0 && readRow(startRow)?.isWrapped) startRow -= 1;

      const flatCells: ReturnType<ActiveBufferLine["getCell"]>[] = [];
      // The cell of each UTF-16 unit Urls matches on: an emoji is two units.
      const cellCoords: Array<{ x: number; y: number }> = [];
      for (let row = startRow; ; row += 1) {
        const line = readRow(row);
        if (!line || (row > startRow && !line.isWrapped)) break;
        for (let col = 0; col < line.length; col += 1) {
          const cell = line.getCell(col);
          flatCells.push(cell);
          cellCoords.push({ x: col, y: row });
          if ((cell?.getCodepoint() ?? 0) > 0xffff) cellCoords.push({ x: col, y: row });
        }
      }

      const synthetic = { length: flatCells.length, getCell: (col: number) => flatCells[col] };
      new UrlProviderCtor({ buffer: { active: { getLine: (r) => (r === 0 ? synthetic : undefined) } } }).provideLinks(0, (matches) =>
        done(
          matches
            ?.map((item) => ({
              ...item,
              range: { start: cellCoords[item.range.start.x]!, end: cellCoords[item.range.end.x]! },
            }))
            .filter(({ range }) => range.start.y <= y && range.end.y >= y),
        ),
      );
    },
  };
}

export function replaceTerminalLinkProviders(terminal: Terminal, providers: readonly CachedLinkProvider[]): void {
  const detector = (
    terminal as unknown as {
      linkDetector?: {
        providers: ILinkProvider[];
        scannedRows: Set<number>;
        cacheLink(link: ILink): void;
        invalidateCache(): void;
        scanRow(row: number): Promise<void>;
      };
    }
  ).linkDetector;
  if (!detector) throw new Error("Terminal links can be routed only after it opens");

  // ghostty forgets its links on write but not on resize, so a reflowed row
  // kept the link it had before (#2784).
  let epoch = 0;
  const baseInvalidate = detector.invalidateCache.bind(detector);
  detector.invalidateCache = () => {
    epoch += 1;
    baseInvalidate();
    providers.forEach((p) => p.invalidate?.());
  };

  // ghostty's own scan, but a write or resize during it drops its now-stale links.
  detector.scanRow = async (row) => {
    const started = epoch;
    detector.scannedRows.add(row);
    const collected: ILink[] = [];
    for (const provider of detector.providers) {
      const items = await new Promise<ILink[] | undefined>((resolve) => provider.provideLinks(row, resolve));
      if (items) collected.push(...items);
    }
    if (started !== epoch) return;
    for (const item of collected) detector.cacheLink(item);
  };

  terminal.onResize(() => detector.invalidateCache());
  detector.providers.length = 0;
  for (const provider of providers) terminal.registerLinkProvider(provider);
}

export function requestTerminalLinkOpen({
  openLink,
  requestConfirmation,
  target,
}: {
  openLink: (uri: string) => void;
  requestConfirmation: (target: TerminalLinkTarget) => void;
  target: TerminalLinkTarget;
}): void {
  if (target.source === "osc8") requestConfirmation(target);
  else openLink(target.uri);
}

export function TerminalLinkOpenDialog({
  onConfirm,
  onOpenChange,
  target,
}: {
  onConfirm: (target: TerminalLinkTarget) => void;
  onOpenChange: (open: boolean) => void;
  target: TerminalLinkTarget | null;
}) {
  return (
    <Dialog open={target !== null} onOpenChange={onOpenChange}>
      <DialogContent>
        {target ? (
          <>
            <DialogHeader>
              <DialogTitle>Open terminal link?</DialogTitle>
              <DialogDescription>
                Terminal output can disguise a link destination. Check the address before opening it.
              </DialogDescription>
            </DialogHeader>
            <div aria-label="Link target" className="max-h-40 overflow-y-auto break-all rounded-xl bg-surface-recessed p-3.5 font-mono text-xs text-foreground">
              {target.uri}
            </div>
            <DialogFooter>
              <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button type="button" onClick={() => onConfirm(target)}>Open</Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
