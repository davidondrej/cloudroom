import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  definePluginApp,
  useRealtime,
  useRpc,
  type PluginComposerApi,
} from "@cloudroom/plugin-sdk/app";
import { stripInvisible, visibleLibrary, type Snippet } from "./library.ts";
import {
  argumentFields,
  compileLibrary,
  renderSnippet,
  requiresClipboard,
  type SnippetIndex,
} from "./template.ts";
import type { rpcContract } from "./server.ts";
import type { View } from "./service.ts";
import { useClipboardHistory } from "./clipboard.ts";
import { phoneSnippets } from "./phone.ts";

import {
  LibraryPanel,
  SnippetForm,
  Arguments,
  Transfer,
  button,
  type Screen,
  type Entry,
  type Scope,
} from "./panels.tsx";
import { SnippetsSettings } from "./settings.tsx";
interface Range {
  before: string;
  selected: boolean;
  selectedText: string;
  replace(remove: number, text: string, cursor?: number): boolean;
}
interface Use {
  row: Snippet;
  scope?: Scope;
  library: Snippet[];
  range?: Range;
  remove: number;
  suffix: string;
  copy?: boolean;
}
interface ComposerTextInputContext {
  dom: HTMLElement;
  text: string;
  before(maxLen: number): string;
  replace(remove: number, text: string, cursor?: number): boolean;
}
type ComposerTextInputHandler = (input: ComposerTextInputContext) => boolean;
const TEXT_INPUT_REGISTRY_KEY = Symbol.for("cloudroom:composer-text-input");
function registerTextInputHandler(handler: ComposerTextInputHandler) {
  const store = window as unknown as Record<
    symbol,
    Set<ComposerTextInputHandler> | undefined
  >;
  let set = store[TEXT_INPUT_REGISTRY_KEY];
  if (!set) {
    set = new Set();
    store[TEXT_INPUT_REGISTRY_KEY] = set;
  }
  set.add(handler);
  return () => {
    set.delete(handler);
  };
}
const openEvent = "cloudroom:snippets-open";
const localChangedEvent = "cloudroom:snippets-changed";
function open(
  screen: Screen,
  composer?: PluginComposerApi,
  threadId?: string | null,
) {
  window.dispatchEvent(
    new CustomEvent(openEvent, { detail: { screen, composer, threadId } }),
  );
}
function rangeOf(element: Element | null) {
  let range: Range | undefined;
  if (element?.isConnected)
    element.dispatchEvent(
      new CustomEvent("cloudroom:composer-text-range", {
        detail: (next: Range) => {
          range = next;
        },
      }),
    );
  return range;
}
function download(value: unknown) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(value, null, 2) + "\n"], {
      type: "application/json",
    }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = "snippets.json";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function formatImportNotice(result: unknown) {
  const { added, skipped, conflicts } = result as {
    added: number;
    skipped: number;
    conflicts: string[];
  };
  return (
    added +
    " added, " +
    skipped +
    " skipped." +
    (conflicts.length ? " Conflicting keywords: " + conflicts.join(", ") : "")
  );
}
function useSnippetLibrary(onOwnerChange?: () => void) {
  const desktop = useRpc<typeof rpcContract>();
  const rpc = useMemo(
    () =>
      document.documentElement.dataset.cloudroomPhone === "true"
        ? phoneSnippets()
        : desktop,
    [desktop],
  );
  const [view, setView] = useState<View | null>(null);
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const openOwner = useRef<string | null>(null);
  const [origin] = useState(() => crypto.randomUUID());
  const latest = useRef(0);
  const lastRefresh = useRef(0);
  const onOwnerChangeRef = useRef(onOwnerChange);
  useLayoutEffect(() => {
    onOwnerChangeRef.current = onOwnerChange;
  });
  const acceptOwner = useCallback((owner: string | null) => {
    if (openOwner.current && openOwner.current !== owner) {
      onOwnerChangeRef.current?.();
    }
    openOwner.current = owner;
  }, []);
  const readView = useCallback(
    async (cloud: boolean) => {
      const version = ++latest.current;
      if (cloud) lastRefresh.current = Date.now();
      try {
        const local = await rpc.call("view", "local");
        if (version !== latest.current) return;
        acceptOwner(local.owner);
        setView((previous) =>
          previous?.owner === local.owner
            ? {
                ...previous,
                ...local,
                organization: previous.organization,
                team: previous.team,
              }
            : local,
        );
        if (cloud && local.owner !== "device") {
          const next = await rpc.call("view", "refresh");
          if (version === latest.current) {
            acceptOwner(next.owner);
            setView(next);
          }
        }
      } catch (error) {
        if (version === latest.current) {
          acceptOwner(null);
          setView(null);
          setProblem(String(error));
        }
      }
    },
    [rpc, acceptOwner],
  );
  const flight = useRef<Promise<void> | null>(null);
  const queued = useRef<boolean | null>(null);
  const refresh = useCallback(
    (cloud = true, changed = false) => {
      if (flight.current) {
        if (changed) queued.current = cloud || queued.current === true;
        return flight.current;
      }
      flight.current = (async () => {
        await readView(cloud);
        while (queued.current !== null) {
          const next = queued.current;
          queued.current = null;
          await readView(next);
        }
      })().finally(() => {
        flight.current = null;
      });
      return flight.current;
    },
    [readView],
  );
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useRealtime("changed", (payload) => {
    if (rpc !== desktop) return;
    const change = payload as { team?: boolean; origin?: string } | null;
    if (change?.origin !== origin) void refresh(change?.team ?? true, true);
  });
  useEffect(() => {
    const signedOut = () => {
      localStorage.removeItem("cloudroom:snippets:session");
      latest.current++;
      acceptOwner(null);
      setView(null);
      if (rpc === desktop) void refresh(true, true);
    };
    const sessionChanged = (event: StorageEvent) => {
      if (rpc !== desktop && event.key === "cloudroom:snippets:session") {
        latest.current++;
        acceptOwner(null);
        setView(null);
        void refresh(true, true);
      }
    };
    const localChanged = (event: Event) => {
      if (rpc === desktop) return;
      const change = (event as CustomEvent<{ team?: boolean; origin?: string }>)
        .detail;
      if (change?.origin !== origin) void refresh(change?.team ?? true, true);
    };
    const online = () => void refresh(true, true);
    window.addEventListener("storage", sessionChanged);
    window.addEventListener("cloudroom:signed-out", signedOut);
    window.addEventListener(localChangedEvent, localChanged);
    window.addEventListener("online", online);
    return () => {
      window.removeEventListener("storage", sessionChanged);
      window.removeEventListener("cloudroom:signed-out", signedOut);
      window.removeEventListener(localChangedEvent, localChanged);
      window.removeEventListener("online", online);
    };
  }, [refresh, rpc, desktop, acceptOwner, origin]);
  const entries = useMemo<Entry[]>(
    () => [
      ...(view?.team ?? []).map((row) => ({
        row,
        scope: "organization" as const,
      })),
      ...(view?.personal ?? []).map((row) => ({
        row,
        scope: "personal" as const,
      })),
    ],
    [view],
  );
  const run = useCallback(
    (argv: string[], selected: Scope = "personal") => {
      if (!view) throw new Error("Wait for your library to load.");
      const result = rpc.call("run", {
        argv: [...argv, "--scope", selected],
        origin,
        owner: view.owner,
        organization: view.organization,
      });
      return result.then(async (value) => {
        if (argv[0] !== "export") {
          const team = selected === "organization" || argv[0] === "share";
          await refresh(team, true);
          if (rpc !== desktop) {
            window.dispatchEvent(
              new CustomEvent(localChangedEvent, { detail: { team, origin } }),
            );
          }
        }
        return value;
      });
    },
    [view, rpc, desktop, origin, refresh],
  );
  const busyRef = useRef(false);
  const action = useCallback(async (job: () => Promise<void>) => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setProblem("");
    setNotice("");
    try {
      await job();
      return true;
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);
  const clearMessages = useCallback(() => {
    setProblem("");
    setNotice("");
  }, []);
  return {
    view,
    entries,
    busy,
    problem,
    setProblem,
    notice,
    setNotice,
    clearMessages,
    openOwner,
    lastRefresh,
    refresh,
    run,
    action,
  };
}
function SnippetsSettingsSection() {
  const {
    view,
    entries,
    busy,
    problem,
    notice,
    setNotice,
    clearMessages,
    openOwner,
    run,
    action,
  } = useSnippetLibrary();
  const library = useMemo(
    () => (view ? visibleLibrary(view.personal, view.team) : []),
    [view],
  );
  const handleCommand = useCallback(
    (argv: string[], scope: Scope = "personal") =>
      action(async () => {
        const result = await run(argv, scope);
        if (argv[0] === "export") {
          download(result);
          return;
        }
        if (argv[0] === "share") setNotice("Published to Organization.");
        if (argv[0] === "import") setNotice(formatImportNotice(result));
      }),
    [action, run, setNotice],
  );
  const handleCopy = useCallback(
    (row: Snippet, values?: Record<string, string>) =>
      action(async () => {
        const isTeam = !!view?.team.includes(row);
        const refs = isTeam ? view!.team : library;
        const needsClipboard = requiresClipboard(row.text, refs);
        if (isTeam && needsClipboard)
          throw new Error("Organization snippets cannot use {clipboard}.");
        const clipboard = needsClipboard
          ? await navigator.clipboard.readText()
          : "";
        if (!view || view.owner !== openOwner.current)
          throw new Error("The account changed. Reopen Snippets.");
        const rendered = renderSnippet(row.text, refs, {
          values,
          clipboard,
        });
        await navigator.clipboard.writeText(
          isTeam ? stripInvisible(rendered.text) : rendered.text,
        );
      }),
    [action, library, view, openOwner],
  );
  return (
    <SnippetsSettings
      view={view}
      entries={entries}
      library={library}
      busy={busy}
      problem={problem}
      notice={notice}
      onDismissMessages={clearMessages}
      onCommand={handleCommand}
      onCopy={handleCopy}
    />
  );
}
function Snippets() {
  const [screen, setScreen] = useState<Screen | null>(null);
  const [editing, setEditing] = useState<Entry | null>(null);
  const [prompt, setPrompt] = useState<Use | null>(null);
  const lastEditor = useRef<Element | null>(null);
  const [target, setTarget] = useState<Range>();
  const [choices, setChoices] = useState<Use[]>([]);
  const [typingError, setTypingError] = useState("");
  const {
    view,
    entries,
    busy,
    problem,
    setProblem,
    notice,
    setNotice,
    openOwner,
    lastRefresh,
    refresh,
    run,
    action,
  } = useSnippetLibrary(() => {
    setChoices([]);
    setEditing(null);
    setPrompt(null);
    setScreen(null);
    setTarget(undefined);
    setTypingError("");
  });
  useEffect(() => {
    if (!typingError) return;
    const timer = window.setTimeout(() => setTypingError(""), 5000);
    return () => window.clearTimeout(timer);
  }, [typingError]);
  const overlayOpen = Boolean(
    screen || prompt || choices.length || problem || notice || typingError,
  );
  const overlayOpenRef = useRef(overlayOpen);
  const close = useCallback(() => {
    if (!overlayOpenRef.current) return;
    setChoices([]);
    setScreen(null);
    setPrompt(null);
    setProblem("");
    setNotice("");
    setTypingError("");
  }, [setNotice, setProblem]);
  // Only personal snippets auto-expand on typing; Organization snippets are picker-only (#5058).
  const compiled = useMemo(
    () =>
      view
        ? compileLibrary(
            view.personal,
            view.mode,
            view.withinWords,
            visibleLibrary(view.personal, view.team),
          )
        : null,
    [view],
  );
  const compiledRef = useRef<SnippetIndex | null>(compiled);
  const ownerRef = useRef<string | null>(view?.owner ?? null);
  const history = useClipboardHistory(
    view?.owner ?? null,
    view?.clipboardHistory ?? false,
  );
  async function perform(use: Use, args: Record<string, string>) {
    const isTeam = use.scope === "organization";
    const index = isTeam ? null : compiledRef.current;
    const meta = index?.compiledOf(use.row);
    const needsClipboard =
      meta && !meta.compileError
        ? meta.needsClipboard
        : requiresClipboard(use.row.text, use.library);
    if (isTeam && needsClipboard)
      throw new Error("Organization snippets cannot use {clipboard}.");
    const clipboard = needsClipboard
      ? await navigator.clipboard.readText()
      : "";
    if (!view || view.owner !== openOwner.current)
      throw new Error("The account changed. Reopen Snippets.");
    const context = {
      values: args,
      clipboard,
      clipboardHistory: history.read(clipboard),
    };
    const rendered =
      meta && index
        ? index.renderSync(meta, context)
        : renderSnippet(use.row.text, use.library, context);
    const text = isTeam ? stripInvisible(rendered.text) : rendered.text;
    const cursor = isTeam ? undefined : rendered.cursor;
    if (needsClipboard) history.remember(clipboard);
    if (use.copy) {
      await navigator.clipboard.writeText(text);
      history.remember(text);
    } else if (use.range) {
      if (!use.range.replace(use.remove, text + use.suffix, cursor))
        throw new Error("The draft changed. Select the snippet again.");
    } else throw new Error("Open a chat to insert a snippet, or choose Copy.");
    close();
  }
  const begin = async (use: Use, fromTyping = false) => {
    try {
      const meta =
        use.scope === "organization"
          ? undefined
          : compiledRef.current?.compiledOf(use.row);
      if (meta && !meta.compileError && !meta.hasArgs) {
        await perform(use, {});
        return;
      }
      const fields = argumentFields(use.row.text, use.library);
      if (fields.length) {
        setPrompt(use);
        setProblem("");
      } else await perform(use, {});
    } catch (error) {
      (fromTyping ? setTypingError : setProblem)(
        error instanceof Error ? error.message : String(error),
      );
    }
  };
  const beginRef = useRef(begin);
  const closeRef = useRef(close);
  useLayoutEffect(() => {
    overlayOpenRef.current = overlayOpen;
    compiledRef.current = compiled;
    ownerRef.current = view?.owner ?? null;
    beginRef.current = begin;
    closeRef.current = close;
  });

  useEffect(() => {
    function show(event: Event) {
      const { screen, composer, threadId } = (
        event as CustomEvent<{
          screen: Screen;
          composer?: PluginComposerApi;
          threadId?: string | null;
        }>
      ).detail;
      const editors = [
        ...document.querySelectorAll("[data-cloudroom-composer]"),
      ].filter((el) => {
        const host = el.closest<HTMLElement>("[data-promptbox]");
        if (composer) return host?.dataset.composerKey === composer.key;
        return (
          el.getClientRects().length &&
          (threadId === undefined ||
            host?.dataset.composerThread === (threadId ?? ""))
        );
      });
      const focused = editors.find((el) => el === document.activeElement);
      const previous = editors.find((el) => el === lastEditor.current);
      setTarget(
        rangeOf(
          focused ?? previous ?? (editors.length === 1 ? editors[0] : null),
        ),
      );
      setChoices([]);
      setEditing(null);
      setProblem("");
      setNotice("");
      setPrompt(null);
      setScreen(screen);
      if (Date.now() - lastRefresh.current >= 60000) void refresh();
    }
    function focus(event: Event) {
      const el = event.target;
      if (!(el instanceof Element)) return;
      const editor =
        el.closest("[data-cloudroom-composer]") ??
        el
          .closest("[data-promptbox]")
          ?.querySelector("[data-cloudroom-composer]");
      if (editor) {
        lastEditor.current = editor;
        if (Date.now() - lastRefresh.current > 60000) void refresh();
      }
    }
    function visible() {
      if (!document.hidden && Date.now() - lastRefresh.current >= 60000)
        void refresh();
    }
    window.addEventListener(openEvent, show);
    document.addEventListener("focusin", focus);
    document.addEventListener("pointerdown", focus);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.removeEventListener(openEvent, show);
      document.removeEventListener("focusin", focus);
      document.removeEventListener("pointerdown", focus);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [refresh, lastRefresh, setNotice, setProblem]);
  const followsCloud = !!(view?.sync || view?.organization);
  useEffect(() => {
    if (!followsCloud) return;
    const timer = window.setInterval(() => {
      if (!document.hidden && Date.now() - lastRefresh.current >= 60000)
        void refresh();
    }, 60000);
    return () => window.clearInterval(timer);
  }, [followsCloud, refresh, lastRefresh]);
  useEffect(() => {
    let active = true;
    const scheduled = new Set<Element>();
    function schedulePostInput(el: Element) {
      if (scheduled.has(el)) return;
      scheduled.add(el);
      queueMicrotask(() => {
        scheduled.delete(el);
        const index = compiledRef.current;
        if (
          !active ||
          !index ||
          index.mode === "off" ||
          ownerRef.current !== openOwner.current ||
          document.activeElement !== el
        )
          return;
        const range = rangeOf(el);
        if (!range || range.selected) return;
        const hit = index.match(range.before);
        if (!hit) return;
        const use = {
          library: index.library,
          range,
          remove: hit.remove,
          suffix: hit.suffix,
        };
        if (hit.choices.length) {
          setProblem("");
          setChoices(hit.choices.map((row) => ({ ...use, row })));
        } else void beginRef.current({ ...use, row: hit.snippet }, true);
      });
    }
    const unregisterTextInput = registerTextInputHandler((input) => {
      const index = compiledRef.current;
      if (
        !index ||
        ownerRef.current !== openOwner.current ||
        !index.canEndWith(input.text)
      )
        return false;
      const before = input.before(index.maxLookback);
      const hit = index.match(before + input.text);
      if (!hit) return false;
      const { compiled: meta } = hit;
      // Conflict picker, arguments form, or async clipboard: let ProseMirror commit the
      // character normally, then run the interactive/async flow in a microtask.
      if (hit.choices.length || meta.hasArgs || meta.needsClipboard) {
        schedulePostInput(input.dom);
        return false;
      }
      let rendered: { text: string; cursor?: number };
      try {
        rendered = index.renderSync(meta);
      } catch (error) {
        setTypingError(error instanceof Error ? error.message : String(error));
        return false;
      }
      if (
        !input.replace(hit.remove, rendered.text + hit.suffix, rendered.cursor)
      )
        return false;
      if (overlayOpenRef.current) closeRef.current();
      return true;
    });
    function onBreak(event: Event) {
      const index = compiledRef.current;
      if (!index || index.mode === "immediate" || index.mode === "off") return;
      const el = event.target;
      if (!(el instanceof Element) || !el.matches("[data-cloudroom-composer]"))
        return;
      schedulePostInput(el);
    }
    function onCompositionEnd(event: Event) {
      const index = compiledRef.current;
      if (!index || index.mode === "off") return;
      const el = event.target;
      if (!(el instanceof Element) || !el.matches("[data-cloudroom-composer]"))
        return;
      schedulePostInput(el);
    }
    document.addEventListener("cloudroom:composer-break", onBreak);
    document.addEventListener("compositionend", onCompositionEnd, false);
    return () => {
      active = false;
      unregisterTextInput();
      document.removeEventListener("cloudroom:composer-break", onBreak);
      document.removeEventListener("compositionend", onCompositionEnd, false);
    };
  }, [openOwner, setProblem]);
  const navigate = (next: Screen) => {
    setEditing(null);
    setChoices([]);
    setPrompt(null);
    setScreen(next);
    setProblem("");
    setNotice("");
  };
  const command = (argv: string[], scope: Scope = "personal") =>
    action(async () => {
      const result = await run(argv, scope);
      if (argv[0] === "export") {
        download(result);
        return;
      }
      if (screen === "create") navigate("search");
      if (argv[0] === "share") setNotice("Published to Organization.");
      if (argv[0] === "import") {
        navigate("search");
        setNotice(formatImportNotice(result));
      }
    });
  if (!screen && !prompt && !choices.length)
    return typingError ? (
      <div
        role="status"
        className="pointer-events-none fixed bottom-4 right-4 z-50 rounded bg-background p-2 text-sm"
      >
        {typingError}
      </div>
    ) : null;
  const labels = {
    search: "Snippets",
    create: editing ? "Edit snippet" : "Create snippet",
    import: "Import snippets",
    export: "Export snippets",
  };
  return (
    <aside
      role="dialog"
      aria-label="Snippets"
      onKeyDown={(e) => {
        // The delete popup sits outside this panel: Escape there closes only the popup.
        if (e.key === "Escape" && e.currentTarget.contains(e.target as Node)) {
          e.stopPropagation();
          close();
        }
      }}
      className="pointer-events-auto fixed inset-y-0 right-0 z-50 flex w-full max-w-md flex-col gap-3 overflow-y-auto border-l bg-background p-4 text-foreground shadow-lg"
    >
      <header className="flex items-center justify-between">
        <h2 className="font-semibold">
          {choices.length
            ? "Choose a snippet"
            : (prompt?.row.name ?? labels[screen ?? "search"])}
        </h2>
        <div className="flex gap-2">
          {screen !== "search" && (
            <button className={button} onClick={() => navigate("search")}>
              Back
            </button>
          )}
          <button className={button} onClick={close}>
            Close
          </button>
        </div>
      </header>
      {problem && <p role="alert">{problem}</p>}
      {notice && <p role="status">{notice}</p>}
      {view?.problem && <p role="status">{view.problem}</p>}
      <fieldset disabled={busy} className="min-w-0 space-y-3">
        {choices.length ? (
          choices.map((use, i) => (
            <button
              key={i}
              className={button}
              onClick={() => {
                setChoices([]);
                void begin(use, true);
              }}
            >
              {use.row.name} ·{" "}
              {view?.team.includes(use.row) ? "Organization" : "Personal"}
              <span className="block line-clamp-2">{use.row.text}</span>
            </button>
          ))
        ) : prompt ? (
          <Arguments
            {...prompt}
            submit={(values) => void action(() => perform(prompt, values))}
          />
        ) : !view ? (
          <p>Loading…</p>
        ) : screen === "search" ? (
          <LibraryPanel
            view={view}
            entries={entries}
            navigate={navigate}
            run={command}
            edit={(e) => {
              setEditing(e);
              setScreen("create");
            }}
            choose={(row, copy) => {
              const scope: Scope = view.team.includes(row)
                ? "organization"
                : "personal";
              void begin({
                row,
                scope,
                library:
                  scope === "organization"
                    ? view.team
                    : visibleLibrary(view.personal, view.team),
                range: target,
                remove: 0,
                suffix: "",
                copy,
              });
            }}
          />
        ) : screen === "create" ? (
          <SnippetForm
            key={editing?.row.id ?? "new"}
            entry={editing}
            initialText={target?.selectedText ?? ""}
            run={command}
          />
        ) : (
          screen && (
            <Transfer
              screen={screen}
              team={!!view.organization}
              run={command}
            />
          )
        )}
      </fieldset>
    </aside>
  );
}
export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: "library", component: Snippets });
  app.slots.settingsSection({
    id: "snippets",
    component: SnippetsSettingsSection,
  });
  for (const [screen, title] of [
    ["search", "Search Snippets"],
    ["create", "Create Snippet"],
    ["import", "Import Snippets"],
    ["export", "Export Snippets"],
  ] as const) {
    app.commands.register({
      id: screen,
      title,
      run: ({ threadId }) => open(screen, undefined, threadId),
    });
  }
  app.composer.customize({
    id: "snippets",
    scopes: ["new-thread", "thread", "side-chat", "queued-message"],
    plusMenu: [
      {
        id: "insert",
        label: "Insert snippet",
        icon: "FileText",
        run: ({ composer }) => open("search", composer),
      },
    ],
  });
});
