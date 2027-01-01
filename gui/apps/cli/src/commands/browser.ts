import { writeFile } from "node:fs/promises";
import {
  DESKTOP_BROWSER_IMPORT_FAILURE_COPY,
  desktopBrowserImportSourceIdSchema,
} from "@cloudroom/host-daemon-contract";
import type {
  ExperimentalDesktopBrowserImportOutcome,
  ExperimentalDesktopBrowserImportSources,
  ExperimentalDesktopBrowserScope,
  ExperimentalDesktopBrowserTabs,
} from "@cloudroom/sdk";
import type { Command } from "commander";
import { action } from "../action.js";
import { createCliRoomSdk } from "../client.js";

interface WindowOpts {
  json?: boolean;
  host: string;
  instance: string;
  generation: string;
}
interface ThreadWindowOpts extends WindowOpts {
  thread: string;
}

const toScope = (o: ThreadWindowOpts): ExperimentalDesktopBrowserScope => ({
  hostId: o.host,
  instanceId: o.instance,
  generation: o.generation,
  threadId: o.thread,
});

function addWindowFlags(cmd: Command): Command {
  return cmd
    .requiredOption("--host <id>", "Browser host ID")
    .requiredOption("--instance <id>", "Desktop window instance ID")
    .requiredOption("--generation <id>", "Desktop connection generation")
    .option("--json", "Print machine-readable JSON output");
}

function addThreadWindowFlags(cmd: Command): Command {
  return addWindowFlags(cmd).requiredOption("--thread <id>", "Owning thread ID");
}

function emit(payload: object, opts: { json?: boolean }, text: string): void {
  console.log(opts.json ? JSON.stringify(payload) : text);
}

function formatTabs(res: ExperimentalDesktopBrowserTabs): string {
  return (
    res.tabs
      .map((t) => `${t.tabId}  ${t.title || t.url}  ${t.control?.controllerLabel ?? "Available"}`)
      .join("\n") || "No browser tabs in this thread"
  );
}

export function formatImportSources(res: ExperimentalDesktopBrowserImportSources): string {
  const lines = res.sources.map((src) => {
    const state = src.unavailable ?? "ready";
    const profiles = src.profiles
      .map(
        (p) =>
          `${p.directory}${p.name === p.directory ? "" : ` "${p.name}"`}${p.cookieCount === undefined ? "" : ` (${p.cookieCount})`}`,
      )
      .join(", ");
    return `${src.id}  ${state}  ${profiles}`.trimEnd();
  });
  return lines.join("\n") || "No importable browsers found";
}

export function formatImportOutcome(res: ExperimentalDesktopBrowserImportOutcome): string {
  if (!res.ok) return `Import failed: ${DESKTOP_BROWSER_IMPORT_FAILURE_COPY[res.reason]}`;
  const skipNote =
    res.skipped > 0
      ? `, skipped ${res.skipped}${res.skippedDomains.length > 0 ? ` (${res.skippedDomains.join(", ")})` : ""}`
      : "";
  return `Imported ${res.imported} cookies${skipNote}`;
}

export function registerBrowserCommands(program: Command, getUrl: () => string): void {
  const browser = program.command("browser").description("Experimental built-in desktop browser control");
  const api = () => createCliRoomSdk(getUrl()).experimental_desktopBrowsers;

  browser
    .command("instances")
    .description("List connected desktop windows on a host")
    .requiredOption("--host <id>", "Browser host ID")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: { host: string; json?: boolean }) => {
        const res = await api().listInstances({ hostId: opts.host });
        emit(
          res,
          opts,
          res.instances.map((i) => `${i.instanceId}  ${i.generation}  ${i.label}`).join("\n") ||
            "No connected desktop windows",
        );
      }),
    );

  addThreadWindowFlags(browser.command("tabs").description("List a thread's native browser tabs")).action(
    action(async (opts: ThreadWindowOpts) => {
      const res = await api().listTabs(toScope(opts));
      emit(res, opts, formatTabs(res));
    }),
  );

  addThreadWindowFlags(browser.command("create").description("Create an agent tab with the project's saved logins"))
    .option("--url <url>", "Initial HTTP(S) URL; defaults to about:blank")
    .option("--reveal", "Show the new native tab")
    .option("--fresh", "Use a clean, temporary profile instead of the saved logins")
    .action(
      action(async (opts: ThreadWindowOpts & { url?: string; reveal?: boolean; fresh?: boolean }) => {
        const res = await api().createTab({
          ...toScope(opts),
          ...(opts.url === undefined ? {} : { url: opts.url }),
          ...(opts.reveal ? { presentation: "reveal" } : {}),
          ...(opts.fresh ? { fresh: true } : {}),
        });
        emit(res, opts, `Created tab ${res.tab.tabId}`);
      }),
    );

  addThreadWindowFlags(browser.command("acquire <tabIds...>").description("Acquire exclusive, expiring control of selected tabs"))
    .requiredOption("--controller <label>", "Visible controller name")
    .option("--ttl-ms <ms>", "Lease duration; defaults to five minutes, maximum thirty")
    .action(
      action(async (tabIds: string[], opts: ThreadWindowOpts & { controller: string; ttlMs?: string }) => {
        const res = await api().acquireControl({
          ...toScope(opts),
          tabIds,
          controllerLabel: opts.controller,
          ...(opts.ttlMs === undefined ? {} : { ttlMs: Number(opts.ttlMs) }),
        });
        emit(res, opts, `Control lease ${res.leaseId} expires ${new Date(res.expiresAt).toISOString()}`);
      }),
    );

  addThreadWindowFlags(browser.command("connection <leaseId>").description("Write private CDP connection JSON to a new local file"))
    .requiredOption("--output <file>", "New credential file (mode 0600); endpoint works only on browser host")
    .action(
      action(async (leaseId: string, opts: ThreadWindowOpts & { output: string }) => {
        const conn = await api().openConnection({ ...toScope(opts), leaseId });
        await writeFile(opts.output, JSON.stringify(conn), { mode: 0o600, flag: "wx" });
        emit(
          { path: opts.output, hostId: conn.hostId, expiresAt: conn.expiresAt },
          opts,
          `Wrote private connection to ${opts.output}`,
        );
      }),
    );

  addThreadWindowFlags(browser.command("release <leaseId>").description("Stop automation and keep tabs open")).action(
    action(async (leaseId: string, opts: ThreadWindowOpts) => {
      emit(await api().releaseControl({ ...toScope(opts), leaseId }), opts, "Released browser control");
    }),
  );

  for (const verb of ["reveal", "close"] as const) {
    const desc = verb === "close" ? "Close a native tab" : "Reveal a native tab in its desktop window";
    addThreadWindowFlags(browser.command(`${verb} <tabId>`).description(desc)).action(
      action(async (tabId: string, opts: ThreadWindowOpts) => {
        const req = { ...toScope(opts), tabId };
        const res = verb === "close" ? await api().closeTab(req) : await api().revealTab(req);
        emit(res, opts, `${verb === "close" ? "Closed" : "Revealed"} tab ${tabId}`);
      }),
    );
  }

  addThreadWindowFlags(browser.command("capture <tabId>").description("Save a native tab screenshot without focusing it"))
    .requiredOption("--output <file>", "New local JPEG file")
    .action(
      action(async (tabId: string, opts: ThreadWindowOpts & { output: string }) => {
        const shot = await api().captureTab({ ...toScope(opts), tabId });
        await writeFile(opts.output, Buffer.from(shot.base64, "base64"), { flag: "wx", mode: 0o600 });
        emit({ path: opts.output, mimeType: shot.mimeType }, opts, `Saved screenshot to ${opts.output}`);
      }),
    );

  addWindowFlags(
    browser.command("import-sources").description("List browsers on the desktop host whose cookies can be imported"),
  ).action(
    action(async (opts: WindowOpts) => {
      const res = await api().listImportSources({
        hostId: opts.host,
        instanceId: opts.instance,
        generation: opts.generation,
      });
      emit(res, opts, formatImportSources(res));
    }),
  );

  addWindowFlags(
    browser
      .command("import-cookies")
      .description("Copy signed-in cookies from an installed browser into the Cloudroom browser"),
  )
    .requiredOption("--from <source>", "Source browser ID from `room-cli browser import-sources`")
    .requiredOption("--profile <directory>", "Source profile directory as printed by `room-cli browser import-sources`")
    .action(
      action(async (opts: WindowOpts & { from: string; profile: string }) => {
        const outcome = await api().importCookies({
          hostId: opts.host,
          instanceId: opts.instance,
          generation: opts.generation,
          sourceId: desktopBrowserImportSourceIdSchema.parse(opts.from),
          sourceProfileDirectory: opts.profile,
        });
        emit(outcome, opts, formatImportOutcome(outcome));
        if (!outcome.ok) process.exitCode = 1;
      }),
    );

  addThreadWindowFlags(
    browser.command("watch").description("Print changed tab snapshots every two seconds until interrupted"),
  ).action(
    action(async (opts: ThreadWindowOpts) => {
      await new Promise<void>((resolve, reject) => {
        const sub = api().subscribe({
          ...toScope(opts),
          onChange: (tabs) => emit(tabs, opts, formatTabs(tabs)),
          onError: (err) => {
            detach();
            reject(err);
          },
        });
        const done = () => {
          detach();
          resolve();
        };
        const detach = () => {
          sub.dispose();
          process.off("SIGINT", done);
          process.off("SIGTERM", done);
        };
        process.once("SIGINT", done);
        process.once("SIGTERM", done);
      });
    }),
  );
}
