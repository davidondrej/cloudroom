import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { getRootComposeRoutePath } from "@cloudroom/client-core";
import {
  deriveProjectNameFromPath,
  PERSONAL_PROJECT_ID,
} from "@cloudroom/domain";
import { Icon } from "@cloudroom/shared-ui/icon";
import { useCreateProject } from "@/hooks/mutations/project-mutations";
import { useProjectSuggestions } from "@/hooks/queries/cloudroom-queries";
import { sidebarNavigationQueryKey } from "@/hooks/queries/query-keys";
import {
  usePickerExecutionOptions,
  useSystemConfig,
  useSystemProviders,
  useSystemProviderStates,
} from "@/hooks/queries/system-queries";
import { usePromptBoxProviderPreference } from "@/hooks/thread-creation-options/persisted-selection-fields";
import { useHostDaemon, useThisComputer } from "@/hooks/useHostDaemon";
import { usePromptDraftHasInput } from "@/hooks/usePromptDraftStorage";
import { setPreferredTheme, usePreferredTheme } from "@/hooks/useTheme";
import { useSetRootComposeProjectId } from "@/lib/composer/new-thread";
import { sdk } from "@/lib/net/sdk";
import {
  MACOS_APP_REGION_NO_DRAG_CLASS,
  MACOS_WINDOW_DRAG_CLASS,
} from "@/lib/room-desktop";
import { ImportChats } from "./settings/ImportChats";
import { RoomLogo } from "./ui/cloudroom-logo";
import { TeleportIllustration } from "./TeleportIllustration";
import cloudUrl from "../../../../assets/room-cloud.png";
import "./first-run.css";

const ideas = [
  [
    "Show me around this project",
    "Give me a tour of this project. Explain the main parts and where to start. Don’t change any files.",
  ],
  [
    "Review my changes",
    "Review my uncommitted changes and point out anything I might have missed. Don’t edit files.",
  ],
  [
    "Suggest tests",
    "Suggest three useful tests for this project and tell me why each matters. Don’t write them yet.",
  ],
] as const;

const generalIdeas = [
  [
    "Plan a new project",
    "Ask me what I want to build, then suggest a small first step.",
  ],
  [
    "Work through a bug",
    "Help me narrow down a bug. Start by asking what I expected and what happened instead.",
  ],
  [
    "Design a test plan",
    "Ask me about the feature I’m building, then help me plan the most useful tests.",
  ],
] as const;

export function FirstRun({
  close,
  renderCloudSetup,
  palette,
  notice,
}: {
  close: () => void;
  renderCloudSetup: (back: () => void, local: () => void) => ReactNode;
  palette: CSSProperties;
  notice: ReactNode;
}) {
  const [screen, setScreen] = useState<"welcome" | "task" | "import" | "cloud">(
    "welcome",
  );
  const [text, setText] = useState("");
  const [folder, setFolder] = useState("");
  const [agent, setAgent] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const theme = usePreferredTheme();
  const computer = useThisComputer();
  const welcome = screen === "welcome";
  const back = () => setScreen("welcome");
  const local = () => setScreen("task");
  useEffect(() => {
    heading.current?.focus();
  }, [welcome]);
  if (screen === "cloud") return renderCloudSetup(back, local);
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Content
          className="first-run"
          style={palette}
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            heading.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (welcome) return;
            event.preventDefault();
            back();
          }}
        >
          <header className={MACOS_WINDOW_DRAG_CLASS}>
            <div className="fr-brand">
              <RoomLogo className="size-8" />
              cloudroom
            </div>
            <div className={MACOS_APP_REGION_NO_DRAG_CLASS}>
              {!welcome && (
                <button type="button" onClick={back}>
                  <Icon name="ArrowLeft" aria-hidden /> Back
                </button>
              )}
              <button
                type="button"
                aria-label={`Use ${theme === "dark" ? "light" : "dark"} mode`}
                onClick={() =>
                  setPreferredTheme(theme === "dark" ? "light" : "dark")
                }
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  {theme === "dark" ? (
                    <>
                      <circle cx="12" cy="12" r="4" />
                      <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" />
                    </>
                  ) : (
                    <path d="M20 15A9 9 0 0 1 9 4a9 9 0 1 0 11 11Z" />
                  )}
                </svg>
              </button>
            </div>
          </header>
          <main>
            {welcome ? (
              <section className="fr-welcome">
                <TeleportIllustration />
                <Dialog.Title asChild>
                  <h1 tabIndex={-1} ref={heading}>
                    One thread, <em>anywhere.</em>
                  </h1>
                </Dialog.Title>
                <p className="fr-story">
                  Start a coding task on {computer}. With Teleport, you can move
                  a supported thread to the cloud and let your agent keep
                  working.
                </p>
                <div className="fr-actions">
                  <button type="button" className="fr-primary" onClick={local}>
                    <Icon name="Laptop" aria-hidden />
                    {text.trim()
                      ? "Continue your draft"
                      : `Start on ${computer}`}
                  </button>
                  <button
                    type="button"
                    className="fr-cloud"
                    onClick={() => setScreen("cloud")}
                  >
                    <Icon name="Cloud" aria-hidden /> Set up Cloud
                  </button>
                </div>
                <button
                  type="button"
                  className="fr-link"
                  onClick={() => setScreen("import")}
                >
                  Import existing chats <Icon name="ArrowRight" aria-hidden />
                </button>
              </section>
            ) : (
              <section className="fr-work">
                <img width="62" height="62" alt="" src={cloudUrl} />
                <Dialog.Title asChild>
                  <h1 tabIndex={-1} ref={heading}>
                    {screen === "task" ? (
                      <>
                        Your first <em>task.</em>
                      </>
                    ) : (
                      <>
                        Bring your <em>chats.</em>
                      </>
                    )}
                  </h1>
                </Dialog.Title>
                <div
                  className="fr-switch"
                  role="group"
                  aria-label="Starting point"
                >
                  <button
                    type="button"
                    aria-pressed={screen === "task"}
                    onClick={() => setScreen("task")}
                  >
                    New thread
                  </button>
                  <button
                    type="button"
                    aria-pressed={screen === "import"}
                    onClick={() => setScreen("import")}
                  >
                    Import chats
                  </button>
                </div>
                {screen === "import" ? (
                  <>
                    <div className="fr-box fr-import">
                      <ImportChats onStart={close} alwaysOfferExport />
                    </div>
                    <p className="fr-note">
                      Import a local copy, then open a chat in the sidebar. Your
                      originals stay where they are.
                    </p>
                  </>
                ) : (
                  <FirstTask
                    text={text}
                    setText={setText}
                    folder={folder}
                    setFolder={setFolder}
                    agent={agent}
                    setAgent={setAgent}
                    close={close}
                  />
                )}
              </section>
            )}
          </main>
          <footer>
            <div>{notice}</div>
            <div>
              <button type="button" onClick={close}>
                Skip setup
              </button>
            </div>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function FirstTask({
  text,
  setText,
  agent,
  setAgent,
  folder,
  setFolder,
  close,
}: {
  text: string;
  setText: (value: string) => void;
  agent: string;
  setAgent: (value: string) => void;
  folder: string;
  setFolder: (value: string) => void;
  close: () => void;
}) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const { localHostId, localDaemonHostId, supportsNativeFolderPicker } =
    useHostDaemon();
  const here = useThisComputer();
  const setProject = useSetRootComposeProjectId();
  const provider = usePromptBoxProviderPreference();
  const existingDraft = usePromptDraftHasInput({ kind: "new-thread" });
  const create = useCreateProject();
  const suggestions = useProjectSuggestions();
  const recent =
    suggestions?.repos.filter((repo) => repo.source === "mac").slice(0, 6) ??
    [];
  const routing = localHostId ? { hostId: localHostId } : { enabled: false };
  const providers = useSystemProviders(routing);
  const states = useSystemProviderStates({ ...routing, poll: false });
  const hidden = useSystemConfig().data?.generalSettings.hiddenProviderIds;
  const health = useMemo(
    () => new Map(states.data?.providers.map((p) => [p.providerId, p])),
    [states.data],
  );
  const ready = (id: string) => {
    const state = health.get(id);
    return state?.status === "ready" && state.modelCount !== 0;
  };
  const agents = providers.data?.filter(
    (p) =>
      !hidden?.includes(p.id) &&
      p.id !== "uncensored" &&
      p.id !== "cloudroom-agent",
  );
  const chosen = agent || agents?.find((p) => ready(p.id))?.id || "";
  const selected = health.get(chosen);
  // A CLI version proves installation, not sign-in. Only discover models for the chosen agent.
  const checkModels = Boolean(localHostId && selected?.installationOnly);
  const discovery = usePickerExecutionOptions({
    ...routing,
    providerId: chosen || undefined,
    enabled: checkModels,
  });
  const catalog =
    checkModels && discovery.isVerified ? discovery.data : undefined;
  const needsLogin = (id: string) => {
    const status = health.get(id)?.status;
    return (
      status === "unauthenticated" ||
      status === "expired" ||
      (id === chosen && catalog?.modelLoadError?.code === "auth_required")
    );
  };
  const agentStatus = (id: string) => {
    const state = health.get(id);
    if (!state) return "";
    if (needsLogin(id)) return "Sign in";
    if (id === chosen && catalog) {
      if (catalog.modelLoadError?.code === "missing_executable")
        return "Not installed";
      if (!catalog.modelLoadError)
        return catalog.models.length ? "Ready" : "No models";
    }
    if (ready(id)) return "Ready";
    if (state.status === "not_installed") return "Not installed";
    if (state.status === "unsupported_version") return "Update required";
    if (state.modelCount === 0) return "No models";
    return state.installationOnly ? "Installed" : "";
  };
  const input = useRef<HTMLTextAreaElement>(null);
  const [invalid, setInvalid] = useState(false);
  const pick = useMutation({
    mutationFn: async () => {
      if (!localDaemonHostId || !localHostId) return;
      const { path } = await sdk.hosts.pickFolder({
        hostId: localHostId,
        clientHostId: localDaemonHostId,
      });
      if (path) setFolder(path);
    },
  });
  const review = useMutation({
    mutationFn: async () => {
      if (folder) {
        if (!localHostId)
          throw new Error(`Reconnect ${here} to open the folder.`);
        const project = await create.mutateAsync({
          name: deriveProjectNameFromPath(folder),
          source: { type: "local_path", hostId: localHostId, path: folder },
        });
        await client.invalidateQueries({
          queryKey: sidebarNavigationQueryKey(),
        });
        return project.id;
      }
      return PERSONAL_PROJECT_ID;
    },
  });
  const busy = pick.isPending || review.isPending;
  if (existingDraft)
    return (
      <button className="fr-primary" type="button" onClick={close}>
        Continue your draft <Icon name="ArrowRight" aria-hidden />
      </button>
    );
  return (
    <>
      <form
        className="fr-box fr-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          if (!text.trim()) {
            setInvalid(true);
            input.current?.focus();
            return;
          }
          review.mutate(undefined, {
            onSuccess: (projectId) => {
              setProject(projectId);
              if (chosen) provider.setValue(chosen);
              void navigate(getRootComposeRoutePath(), {
                state: {
                  focusPrompt: true,
                  executionTarget: "local",
                  initialPrompt: text.trim(),
                },
              });
              close();
            },
          });
        }}
      >
        <div className="fr-editor">
          <label htmlFor="first-task">What should your agent do?</label>
          <textarea
            id="first-task"
            ref={input}
            value={text}
            rows={3}
            placeholder="Describe a task or choose an idea below…"
            aria-invalid={invalid}
            aria-describedby="first-task-error"
            disabled={busy}
            onChange={(event) => {
              setText(event.target.value);
              setInvalid(false);
            }}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                (event.metaKey || event.ctrlKey) &&
                !event.nativeEvent.isComposing &&
                !event.repeat
              ) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <p id="first-task-error" role="alert">
            {invalid
              ? "Write a task or pick an idea first."
              : (pick.error ?? review.error)?.message}
          </p>
          {(folder ? ideas : generalIdeas).map(([label, prompt]) => (
            <button
              type="button"
              key={label}
              disabled={busy}
              onClick={() => {
                setText(prompt);
                setInvalid(false);
                input.current?.focus();
              }}
            >
              <Icon name="ArrowRight" aria-hidden /> {label}
            </button>
          ))}
        </div>
        <div className="fr-options">
          <label>
            Project
            <span className="fr-select">
              <select
                value={folder}
                disabled={busy}
                onChange={(event) =>
                  event.target.value === "pick"
                    ? pick.mutate()
                    : setFolder(event.target.value)
                }
              >
                <option value="">No project</option>
                {supportsNativeFolderPicker &&
                  localDaemonHostId &&
                  localHostId && <option value="pick">Open a folder…</option>}
                {folder && !recent.some((repo) => repo.path === folder) && (
                  <option value={folder}>
                    {deriveProjectNameFromPath(folder)}
                  </option>
                )}
                {recent.map((repo) => (
                  <option key={repo.path} value={repo.path}>
                    {repo.name}
                  </option>
                ))}
              </select>
              <Icon name="ChevronDown" aria-hidden />
            </span>
          </label>
          <label>
            Agent
            <span className="fr-select">
              <select
                value={chosen}
                disabled={busy || !agents?.length}
                onChange={(event) => setAgent(event.target.value)}
              >
                {!chosen && (
                  <option value="">
                    {states.isPending
                      ? "Checking agents…"
                      : "Choose in composer"}
                  </option>
                )}
                {agents?.map((p) => {
                  const status = agentStatus(p.id);
                  return (
                    <option key={p.id} value={p.id}>
                      {p.displayName}
                      {status && ` · ${status}`}
                    </option>
                  );
                })}
              </select>
              <Icon name="ChevronDown" aria-hidden />
            </span>
          </label>
          <p>
            <Icon name="Laptop" aria-hidden /> Local thread on {here}
          </p>
          <button type="submit" disabled={busy} className="fr-primary">
            {busy ? "Opening…" : "Review draft"}{" "}
            <Icon name="ArrowRight" aria-hidden />
          </button>
        </div>
      </form>
      <p className="fr-note" aria-live="polite">
        {needsLogin(chosen) && selected?.loginCommand ? (
          <>
            Run <code>{selected.loginCommand}</code> in Terminal to sign
            in.{" "}
          </>
        ) : null}
        {folder
          ? "Review adds this folder to Cloudroom."
          : "You can add a project later."}{" "}
        Your task won’t run until you send it.
      </p>
    </>
  );
}
