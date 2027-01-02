import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type {
  RoomDesktopTalkBarAction,
  RoomDesktopTalkBarApi,
  RoomDesktopTalkBarState,
} from "@cloudroom/desktop-contract";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import type { SidebarBootstrapResponse } from "@cloudroom/server-contract";
import { Icon, isBuiltinIconName } from "@cloudroom/shared-ui/icon";
import { z } from "zod";
import { emptyPromptDraftState } from "@cloudroom/client-core";
import {
  NewThreadComposer,
  type NewThreadComposerState,
  type NewThreadComposerSubmission,
} from "@/components/promptbox/NewThreadComposer";
import { clearCloudroomRequestId } from "@/hooks/queries/cloudroom-queries";
import { useSidebarNavigation } from "@/hooks/queries/sidebar-navigation-query";
import {
  useCreateThread,
  useSendThreadMessage,
} from "@/hooks/mutations/thread-runtime-mutations";
import {
  discardVoice,
  HOME_VOICE_TARGET,
  NO_SPACE,
  saveVoiceText,
  useUnsentVoice,
} from "@/hooks/useUnsentVoice";
import {
  getPromptDraftAccessor,
  createSpokenMessageId,
  clearStaleTalkDrafts,
  holdPendingPromptMessage,
} from "@/hooks/usePromptDraftStorage";
import { setWindowBorrowed } from "@/lib/shell/visibility";
import { useVoiceInput, type TranscriptDelivery } from "@/hooks/useVoiceInput";
import { useRootComposeProjectId } from "@/lib/composer/new-thread";
import {
  getMutationErrorMessage,
  isDefiniteRejection,
} from "@/lib/display/errors";
import { recordFeatureUse } from "@/lib/feature-usage";
import { listenToTrack } from "@/lib/mic-loudness";
import { callPluginRpc } from "@/lib/plugins/sdk-hooks";
import { getRoomDesktopInfo } from "@/lib/room-desktop";

const LEVEL_MS = 33;
/** A recording under a second can't be transcribed, so a short "yes" records a little longer. */
const MIN_RECORDING_MS = 1_050;
/** People let go on their last word. */
const TAIL_MS = 200;
/** Forgotten in hands-free: it stops listening and keeps the words. */
const SILENCE_MS = 60_000;
const MAX_MS = 20 * 60_000;
/** Few enough to flip through while talking. */
const PROJECTS = 3;
/** Without a word in it, a shorter recording is a slip or a try, not something to keep. */
const KEEP_EMPTY_SECONDS = 30;
/** The new-thread settings are still loading. Past this, their own reason shows. */
const THREAD_READY_MS = 8_000;
/** The pill doesn't wait longer than this. A first thread in a project can copy its whole repo. */
const LEAVE_MS = 500;
const GIVE_BACK_MS = 1_000;

const directorSchema = z.object({
  threadId: z.string().nullable(),
  config: z.object({ ping: z.boolean(), icon: z.string(), color: z.string() }),
});
type Director = z.infer<typeof directorSchema>;
type Action = RoomDesktopTalkBarAction;
type Step = RoomDesktopTalkBarState["step"];
type SidebarProject = SidebarBootstrapResponse["projects"][number];

/** Null while it is off. Throws if nobody can tell. Its thread can take a moment to find, so only `withThread`. */
async function findDirector(withThread: boolean): Promise<Director | null> {
  try {
    const view = directorSchema.parse(
      await callPluginRpc(fetch, "director", "target", { thread: withThread }),
    );
    return view.config.ping ? view : null;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "unknown_plugin" || code === "plugin_not_running") return null;
    throw new Error("Couldn't reach your Director", { cause: error });
  }
}

/** The talk bar over other apps (docs/scopes/talk-bar.md). The desktop shell shows it; this window records and sends. */
export function TalkBar() {
  const api = getRoomDesktopInfo()?.talkBar;
  return api ? <TalkBarHost api={api} /> : null;
}

function TalkBarHost({ api }: { api: RoomDesktopTalkBarApi }) {
  /** One per press. An earlier one can still be sending. */
  const [sessions, setSessions] = useState<
    readonly { id: number; inbox: Inbox }[]
  >([]);
  /** Undefined until the first answer. Kept after that, so the pill never waits for it. */
  const [director, setDirector] = useState<Director | null>();
  const latestId = useRef(0);
  const inboxes = useRef(new Map<number, Inbox>());
  const icon = useRef<HTMLSpanElement>(null);
  const giveBack = useRef<ReturnType<typeof setTimeout>>(undefined);

  const look = useCallback(async (withThread = false) => {
    const next = await findDirector(withThread);
    setDirector(next);
    return next;
  }, []);
  useEffect(() => void look().catch(() => {}), [look]);

  useEffect(
    () =>
      api.onAction((action) => {
        if (action.type !== "open") {
          inboxes.current.get(action.id)?.receive(action);
          return;
        }
        latestId.current = action.id;
        clearTimeout(giveBack.current);
        setWindowBorrowed(true);
        const inbox = createInbox();
        inboxes.current.set(action.id, inbox);
        setSessions((open) => [...open, { id: action.id, inbox }]);
        void look().catch(() => {});
      }),
    [api, look],
  );
  const end = useCallback((id: number) => {
    inboxes.current.delete(id);
    setSessions((open) => open.filter((one) => one.id !== id));
  }, []);
  const isIdle = sessions.length === 0;
  useEffect(() => {
    if (!isIdle) return;
    api.update(null);
    // Once the shell has let this window be hidden again.
    giveBack.current = setTimeout(() => setWindowBorrowed(false), GIVE_BACK_MS);
    return () => clearTimeout(giveBack.current);
  }, [api, isIdle]);

  const name = director?.config.icon ?? "";
  return (
    <>
      <span ref={icon} hidden>
        {isBuiltinIconName(name) ? <Icon name={name} /> : null}
      </span>
      {sessions.map(({ id, inbox }) => (
        <TalkBarSession
          key={id}
          id={id}
          api={api}
          director={director}
          // "Rank" is the Director's own icon, which the pill draws itself.
          readIcon={() =>
            icon.current?.querySelector("svg")?.outerHTML ??
            (/^\w*$/.test(name) ? null : name)
          }
          look={look}
          inbox={inbox}
          isLatest={() => latestId.current === id}
          onEnd={end}
        />
      ))}
    </>
  );
}

/** Holds what the user did until their session is there to hear it. */
interface Inbox {
  receive(action: Action): void;
  listen(listener: (action: Action) => void): void;
}
function createInbox(): Inbox {
  const early: Action[] = [];
  let listener: ((action: Action) => void) | undefined;
  return {
    receive: (action) => (listener ? listener(action) : void early.push(action)),
    listen(next) {
      listener = next;
      for (const action of early.splice(0)) next(action);
    },
  };
}

interface ThreadRequest {
  text: string;
  resolve: () => void;
  reject: (error: unknown) => void;
}

function TalkBarSession({
  id,
  api,
  director,
  readIcon,
  look,
  inbox,
  isLatest,
  onEnd,
}: {
  id: number;
  api: RoomDesktopTalkBarApi;
  director: Director | null | undefined;
  readIcon: () => string | null;
  look: (withThread: boolean) => Promise<Director | null>;
  inbox: Inbox;
  isLatest: () => boolean;
  onEnd: (id: number) => void;
}) {
  const [homeProjectId] = useRootComposeProjectId();
  /** Picked in the pill, for this message only, so the New thread screen stays as they left it. */
  const [ownProjectId, setOwnProjectId] = useState<string | null>(null);
  const projectId = ownProjectId ?? homeProjectId;
  const { data: navigation } = useSidebarNavigation();
  const { mutateAsync: createThread } = useCreateThread();
  const { mutateAsync: sendMessage } = useSendThreadMessage();
  const [wantsThread, setWantsThread] = useState(false);
  /** Set as they let go: nothing that loads or changes later may send it somewhere else. */
  const [sendsToThread, setSendsToThread] = useState<boolean | null>(null);
  const isForThread = sendsToThread ?? (wantsThread || director === null);
  /** The project and machine the pill showed as they let go. A new thread goes there, or the text stays theirs. */
  const promised = useRef<{ projectId: string; place: string } | null>(null);
  const settlePlace = () => {
    setSendsToThread(isForThread);
    setOwnProjectId(projectId);
    const shown = composer.current;
    promised.current = shown && {
      projectId: shown.projectId,
      place: shown.executionTarget,
    };
  };
  /** Null while the mic decides. */
  const [ownStep, setStep] = useState<Step | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [insert, setInsert] =
    useState<RoomDesktopTalkBarState["insert"]>(null);
  const [request, setRequest] = useState<ThreadRequest | null>(null);
  const [isDelivering, setIsDelivering] = useState(false);
  const [place, setPlace] = useState<"cloud" | "local" | null>(null);
  const [project, setProject] = useState<string | null>(null);
  const composer = useRef<NewThreadComposerState | null>(null);
  const keepComposer = useCallback((next: NewThreadComposerState) => {
    composer.current = next;
    setPlace(next.executionTarget);
    setProject(
      next.isProjectless ? null : (next.currentProject?.name ?? null),
    );
  }, []);
  /** What happens with the recording's text. */
  const intent = useRef<"send" | "edit">("edit");
  const [willSend, setWillSend] = useState(false);
  const home = getPromptDraftAccessor(HOME_VOICE_TARGET.draftScope);
  const composerScope = { kind: "talk-bar", id } as const;
  const composerKey = getPromptDraftAccessor(composerScope).storageKey;
  useEffect(() => {
    // Storage can be disabled. The recording and in-memory draft still work.
    try {
      clearStaleTalkDrafts(id);
    } catch {}
    return () => {
      try {
        clearCloudroomRequestId(composerKey);
      } catch {}
    };
  }, [composerKey, id]);
  /** The Cloud request of the last try. New thread sends unchanged words with it, so they can't start two threads. */
  const readRequest = () => {
    try {
      const value = localStorage.getItem(`cloudroom-request:${composerKey}`);
      if (value !== null) return { key: `cloudroom-request:${home.storageKey}`, value };
    } catch {}
    return undefined;
  };
  const [holdId] = useState(createSpokenMessageId);
  /** Where the recording waits if it fails. Its text may come much later, when they write something else there. */
  const voiceTarget = { ...HOME_VOICE_TARGET, aside: holdId };
  /** Words with no other copy: in the pill's box, or on their way. New thread shows them if Cloudroom ends first. */
  const held = useRef({ text: "", release: () => {} });
  const [unsaved, setUnsaved] = useState(false);
  /** Set when there was no space to save them: the recording is the only other copy, until they are saved or sent. */
  const audio = useRef<{ letGo: () => void; keep: (why: Error) => void }>(null);
  const hold = (text: string) => {
    if (text === "") held.current.release();
    held.current = {
      text,
      release: holdPendingPromptMessage(
        home.storageKey,
        { ...emptyPromptDraftState(), text },
        readRequest(),
        holdId,
      ),
    };
    const saved = text === "" || home.hasPendingMessage(holdId);
    setUnsaved(!saved);
    if (saved) audio.current?.letGo();
  };
  /** The last try, in case the same words go out again. */
  const lastTry = useRef({ text: "", requestId: "", mayHaveArrived: false });
  /** Shows the words above the New thread box, never in it: they may be writing or recording another message there. */
  const setAside = (text: string): boolean => {
    if (text === "") return true;
    const { mayHaveArrived, text: tried } = lastTry.current;
    const request = readRequest();
    const isSaved = home.failPendingMessage({
      id: holdId,
      draft: { ...emptyPromptDraftState(), text },
      uncertain: mayHaveArrived && tried === text,
      ...(request ? { request } : {}),
    });
    held.current = { text: "", release: () => {} };
    if (isSaved) audio.current?.letGo();
    else audio.current?.keep(new Error(NO_SPACE));
    return isSaved;
  };
  /** The pill closed without them. */
  const hasLeftPill = useRef(false);
  const isHere = () => isLatest() && !hasLeftPill.current;
  const isCancelled = useRef(false);
  /** The recording's text is here, or nobody wants it. */
  const isSettled = useRef(false);
  const isStarted = useRef(false);
  const stopTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const heard = useRef({ since: 0, last: 0 });

  const fail = (reason: string) => {
    isSettled.current = true;
    setNote(reason);
    setStep("failed");
  };
  const putBack = (text: string, reason: string | null = null) => {
    hold(text);
    setSendsToThread(null);
    setInsert((last) => ({ key: (last?.key ?? 0) + 1, text }));
    setNote(reason);
    setStep("waiting");
  };
  const succeed = (what: string) => {
    setNote(what);
    setStep("sent");
  };

  /** The New thread screen's own way to start one, with the project, agent and machine picked there. */
  const startThread = async (text: string): Promise<string> => {
    isStarted.current = false;
    try {
      await new Promise<void>((resolve, reject) =>
        setRequest({ text, resolve, reject }),
      );
    } finally {
      setRequest(null);
    }
    // A question about the agent can only show in the app window.
    if (!isStarted.current)
      throw new Error("Cloudroom has a question for you in its window");
    const project = composer.current?.currentProject;
    return project && !composer.current?.isProjectless
      ? `Started in ${project.name}`
      : "Thread started";
  };
  const onSubmitThread = async (submission: NewThreadComposerSubmission) => {
    isStarted.current = true;
    const { sendAt: _sendAt, modelDefaultReasoning, ...thread } = submission;
    const wanted = promised.current;
    if (
      wanted !== null &&
      (thread.projectId !== wanted.projectId ||
        (thread.executionTarget ?? "local") !== wanted.place)
    )
      throw new Error("The project or machine changed. Send again to use this one");
    lastTry.current.mayHaveArrived = true;
    // With its request now, in case Cloudroom quits before the answer.
    hold(held.current.text);
    await createThread(
      modelDefaultReasoning ? { ...thread, reasoningLevel: undefined } : thread,
    );
  };
  const sendToDirector = async (text: string): Promise<string> => {
    const now = await look(true);
    // Never a thread they didn't ask for.
    if (now === null)
      throw new Error("Your Director is off. Send again to start a thread.");
    const threadId =
      now.threadId ??
      z
        .object({ threadId: z.string() })
        .parse(await callPluginRpc(fetch, "director", "open")).threadId;
    lastTry.current.mayHaveArrived = true;
    await sendMessage({
      id: threadId,
      input: [{ type: "text", text, mentions: [] }],
      mode: "queue-if-active",
      requestId: lastTry.current.requestId,
    });
    return "Sent to Director";
  };

  const deliver = async (text: string) => {
    hold(text);
    // Else it was settled as they let go, and may have changed since.
    if (sendsToThread === null) settlePlace();
    setStep("sending");
    setNote(null);
    setIsDelivering(true);
    // The same words again: if the first try did arrive, they don't arrive twice.
    if (lastTry.current.text !== text)
      lastTry.current = {
        text,
        requestId: crypto.randomUUID(),
        mayHaveArrived: false,
      };
    const { mayHaveArrived } = lastTry.current;
    let hasLeft = false;
    const leave = setTimeout(() => {
      hasLeft = true;
      succeed("On its way");
    }, LEAVE_MS);
    try {
      const done = await (latest.current.isForThread
        ? startThread(text)
        : sendToDirector(text));
      hold("");
      if (!hasLeft) succeed(done);
    } catch (error) {
      clearTimeout(leave);
      // A refusal says nothing about an earlier try.
      if (isDefiniteRejection(error))
        lastTry.current.mayHaveArrived = mayHaveArrived;
      const reason = getMutationErrorMessage({
        error,
        fallbackMessage: "Could not send",
      });
      if (!hasLeft && !isCancelled.current && isHere())
        return putBack(text, reason);
      // Nobody sees the pill anymore.
      setAside(text);
      fail(`${reason}. Your words are in New thread.`.replace("..", "."));
    } finally {
      clearTimeout(leave);
      setIsDelivering(false);
    }
  };

  const onTranscript: TranscriptDelivery = async (
    text,
    { retry, replace, finish },
  ) => {
    recordFeatureUse(
      "voice",
      latest.current.isForThread &&
        composer.current?.executionTarget === "cloud"
        ? "cloud_sandbox"
        : "local",
    );
    isSettled.current = true;
    finish();
    // A later try: by now they may have said it again, so never send it by itself.
    if (retry) await saveVoiceText(voiceTarget, text, { submit: false, replace });
    else if (intent.current === "edit" && !isHere()) {
      const isSaved = setAside(text);
      onEnd(id);
      if (!isSaved) throw new Error(NO_SPACE);
    } else {
      // Not awaited: the next recording's text, in any chat, waits for this one to land.
      if (intent.current === "send") void latest.current.deliver(text);
      else putBack(text);
      if (!home.hasPendingMessage(holdId))
        await new Promise<void>((letGo, keep) => {
          audio.current = { letGo, keep };
        });
    }
  };
  // A recording that fails waits in the New thread box.
  const voice = useVoiceInput({
    onTranscript,
    onError: fail,
    recordingMeta: voiceTarget,
    dropEmptyUnder: KEEP_EMPTY_SECONDS,
  });
  const { isSupported, liveText, start, state: voiceState, stream } = voice;
  const unsentVoice = useUnsentVoice(HOME_VOICE_TARGET.draftScope);
  const step =
    ownStep ??
    (voiceState === "recording"
      ? "talking"
      : voiceState === "transcribing"
        ? "writing"
        : "opening");

  const isAsked = useRef(false);
  useEffect(() => {
    if (!isSupported || isAsked.current || isSettled.current) return;
    isAsked.current = true;
    void start();
  }, [isSupported, start]);

  const wasBusy = useRef(false);
  useEffect(() => {
    if (voiceState === "recording" || voiceState === "transcribing")
      wasBusy.current = true;
    else if (voiceState === "idle" && wasBusy.current && !isSettled.current) {
      const recordingId = latest.current.voice.getRecordingId();
      const unsent = unsentVoice.find(({ id }) => id === recordingId);
      if (!unsent) {
        // Dropped, with no words in it. They wanted the box, so they can still type.
        isSettled.current = true;
        if (!latest.current.isHere()) onEnd(id);
        else if (intent.current === "edit") latest.current.putBack("");
        else fail("Didn't hear any words");
      } else
        fail(`${unsent.reason ?? "Not sent."} Your recording is in New thread.`);
    }
  }, [id, onEnd, unsentVoice, voiceState]);

  /** Ends the recording, and sends its text or puts it in the box. */
  const finish = (next: "send" | "edit") => {
    intent.current = next;
    setWillSend(next === "send");
    if (next === "send") settlePlace();
    setStep("writing");
    const recorded = Date.now() - heard.current.since;
    stopTimer.current = setTimeout(
      () => latest.current.voice.stop(false),
      Math.max(TAIL_MS, MIN_RECORDING_MS - recorded),
    );
  };
  useEffect(() => () => clearTimeout(stopTimer.current), []);

  /** The Director, the New thread screen's project, then the most recently used ones, like its picker. */
  const nextPlace = () => {
    const newest = ({ updatedAt, threads }: SidebarProject) =>
      Math.max(updatedAt, ...threads.map((thread) => thread.updatedAt));
    const home = homeProjectId ?? PERSONAL_PROJECT_ID;
    // The name is all the pill shows, so a second project with the same one would look stuck.
    const shown = new Map<string, string>();
    for (const { id, name } of (navigation?.projects ?? []).toSorted(
      (a, b) =>
        Number(b.id === home) - Number(a.id === home) || newest(b) - newest(a),
    ))
      if (!shown.has(name)) shown.set(name, id);
    const ids = [...new Set([home, ...shown.values()])].slice(0, PROJECTS);
    const next = isForThread ? ids.indexOf(projectId ?? home) + 1 : 0;
    setSendsToThread(null);
    setOwnProjectId(ids[next] ?? home);
    setWantsThread(next < ids.length);
  };

  const act = (action: Action) => {
    if (action.type === "cancel") {
      isCancelled.current = true;
      // What is already on its way still goes.
      if (isDelivering) return;
      hold("");
      isSettled.current = true;
      const recordingId = voice.getRecordingId();
      voice.cancel();
      // Else its audio stays while it's being written down, or if a backup model wrote it. Esc means they don't want it.
      if (
        recordingId !== null &&
        (voice.state === "transcribing" || step === "waiting")
      )
        discardVoice(recordingId);
      onEnd(id);
    } else if (action.type === "leave") {
      hasLeftPill.current = true;
      if (step === "talking") finish("edit");
      else if (step === "opening") {
        isSettled.current = true;
        voice.cancel();
        onEnd(id);
      } else if (step === "waiting") {
        setAside(held.current.text.trim());
        hold("");
        onEnd(id);
      }
    } else if (action.type === "typed") {
      if (step === "waiting") hold(action.text);
    } else if (action.type === "switch") {
      if (!isDelivering) nextPlace();
    } else if (action.type === "send" && action.text !== null) {
      if (step === "waiting") void deliver(action.text);
    } else if (step === "talking") {
      finish(action.type === "edit" ? "edit" : "send");
    } else if (step === "opening") {
      isSettled.current = true;
      voice.cancel();
      if (action.type === "edit") putBack("");
      else fail("The mic wasn't ready yet. Try again.");
    } else if (step === "writing" && action.type === "edit") {
      intent.current = "edit";
      setWillSend(false);
      setSendsToThread(null);
    }
  };
  const latest = useRef({ act, deliver, finish, isForThread, isHere, putBack, voice });
  useLayoutEffect(() => {
    latest.current = { act, deliver, finish, isForThread, isHere, putBack, voice };
  });
  useEffect(
    () => inbox.listen((action) => latest.current.act(action)),
    [inbox],
  );

  const color =
    director?.config.color ||
    getComputedStyle(document.documentElement)
      .getPropertyValue("--primary")
      .trim();
  useEffect(() => {
    api.update({
      id,
      target: isForThread
        ? {
            kind: "thread",
            label: "New thread",
            icon: null,
            color: null,
            place,
            project,
          }
        : {
            kind: "director",
            label: "Director",
            icon: readIcon(),
            color,
            place: null,
            project: null,
          },
      words: liveText,
      step,
      willSend,
      note: unsaved && step === "waiting" ? "Storage is full. Copy your text before closing." : note,
      insert,
    });
    // `readIcon` changes with the Director.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, color, director, id, insert, isForThread, liveText, note, place, project, step, unsaved, willSend]);
  // After the update above, so the pill hears how it ended.
  useEffect(() => {
    if ((step === "sent" || step === "failed") && !isDelivering) onEnd(id);
  }, [id, isDelivering, onEnd, step]);

  useEffect(() => {
    heard.current.last = Date.now();
  }, [liveText]);
  useEffect(() => {
    const track = stream?.getAudioTracks()[0];
    if (voiceState !== "recording" || !track) return;
    const { readLoudness, stop } = listenToTrack(track);
    const since = Date.now();
    heard.current = { since, last: since };
    const timer = setInterval(() => {
      const level = readLoudness();
      const now = Date.now();
      api.level(level);
      if (level > 0) heard.current.last = now;
      if (now - heard.current.last > SILENCE_MS || now - since > MAX_MS) {
        clearInterval(timer);
        latest.current.finish("edit");
      }
    }, LEVEL_MS);
    return () => {
      clearInterval(timer);
      stop();
    };
  }, [api, stream, voiceState]);

  if (!isForThread && request === null) return null;
  return (
    <NewThreadComposer
      projectId={projectId}
      onProjectChange={setOwnProjectId}
      draftStorage={composerScope}
      selectionScope="new-thread"
      preferReadyProviderWhenUnset
      isHidden
      onSubmit={onSubmitThread}
    >
      {(state) => (
        <ThreadStarter
          state={state}
          request={request}
          onChange={keepComposer}
        />
      )}
    </NewThreadComposer>
  );
}

/** Sends through the New thread screen's own composer, once it is ready. Nothing shows in this window. */
function ThreadStarter({
  state,
  request,
  onChange,
}: {
  state: NewThreadComposerState;
  request: ThreadRequest | null;
  onChange: (state: NewThreadComposerState) => void;
}) {
  const { submitDisabledReason } = state;
  const submitted = useRef<ThreadRequest | null>(null);
  const latest = useRef(state);
  useLayoutEffect(() => {
    latest.current = state;
    onChange(state);
  }, [onChange, state]);
  useEffect(() => {
    if (!request) return;
    const setText = (text: string) =>
      latest.current.pluginComposerHost.setDraft({
        text,
        mentions: [],
        attachments: [],
      });
    setText(request.text);
    const timer = setTimeout(() => {
      if (submitted.current === request) return;
      submitted.current = request;
      request.reject(
        new Error(
          latest.current.submitDisabledReason ?? "Could not start the thread",
        ),
      );
    }, THREAD_READY_MS);
    return () => {
      clearTimeout(timer);
      setText("");
    };
  }, [request]);
  useEffect(() => {
    if (!request || submitDisabledReason !== null) return;
    // The composer takes this render's settings only after its children's effects.
    const timer = setTimeout(() => {
      if (submitted.current === request) return;
      submitted.current = request;
      void latest.current.pluginComposerHost
        .submit?.({ experimental_data: null }, undefined)
        .then(request.resolve, request.reject);
    });
    return () => clearTimeout(timer);
  }, [request, submitDisabledReason]);
  return null;
}
