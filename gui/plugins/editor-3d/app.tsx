import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";
import {
  definePluginApp,
  experimental_saveFile as saveFile,
  useComposer,
  useRealtime,
  useRpc,
  type PluginFileOpenerProps,
} from "@cloudroom/plugin-sdk/app";
import { Button } from "@cloudroom/shared-ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Slider } from "@cloudroom/shared-ui/slider";
import { fileUrl, openFile } from "./open-file.js";
import type { rpcContract } from "./server.js";
import { TURN_ENDED } from "./shared.js";
import { SHAPES, type Shape, type Tool, type Vec3 } from "./viewport.js";

const round = (value: number) => Number(value.toPrecision(3));
const measures = (values: Vec3) => values.map(round).join(" × ");

async function download(fileName: string, blob: Blob): Promise<void> {
  if ((await saveFile({ fileName, blob })) === "failed")
    throw new Error("The download could not start.");
}

const GLYPHS = {
  translate:
    "M12 3v18M3 12h18M9.5 5.5L12 3l2.5 2.5M9.5 18.5L12 21l2.5-2.5M5.5 9.5L3 12l2.5 2.5M18.5 9.5L21 12l-2.5 2.5",
  rotate: "M19.5 12a7.5 7.5 0 1 1-2.4-5.5M19.5 3.5v4h-4",
  scale: "M4 14v6h6M20 10V4h-6M4 20l6.5-6.5M20 4l-6.5 6.5",
  add: "M12 5v14M5 12h14",
  duplicate: "M9 9h11v11H9zM15 9V4H4v11h5",
  remove: "M4.5 7h15M9 7V4.5h6V7M6.5 7l.8 12.5h9.4L17.5 7",
  undo: "M8 5L4 9l4 4M4 9h10.5a5.5 5.5 0 0 1 0 11H11",
  redo: "M16 5l4 4-4 4M20 9H9.5a5.5 5.5 0 0 0 0 11H13",
  play: "M7.5 5v14l11-7z",
  pause: "M8.5 5v14M15.5 5v14",
  video: "M3 6.5h12v11H3zM15 10.5l6-3.5v10l-6-3.5",
};

function Glyph({ name }: { name: keyof typeof GLYPHS }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className="size-4" aria-hidden>
      <path
        d={GLYPHS[name]}
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

const toolClass =
  "flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40";

function ToolButton({
  glyph,
  label,
  active,
  ...props
}: {
  glyph: keyof typeof GLYPHS;
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      {...(active === undefined ? {} : { "aria-pressed": active })}
      className={cn(
        toolClass,
        active &&
          "bg-primary text-primary-foreground hover:bg-primary hover:text-primary-foreground",
      )}
      {...props}
    >
      <Glyph name={glyph} />
    </button>
  );
}

const card =
  "rounded-lg border border-border bg-popover text-popover-foreground shadow-md";

function Amount({
  label,
  value,
  onChange,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
}) {
  return (
    <div className="flex min-w-24 flex-1 items-center gap-2 text-xs text-muted-foreground">
      {label}
      <Slider
        value={[value]}
        max={1}
        step={0.01}
        thumbProps={{ "aria-label": label }}
        onValueChange={([next]) => onChange(next ?? value)}
      />
    </div>
  );
}

/** One editor per file. A shared one would mix up the files of two tabs. */
function ModelTab({ path, source, Original }: PluginFileOpenerProps) {
  const url = fileUrl(path, source);
  if (!url) return <Original />;
  return <ModelEditor key={url} url={url} path={path} source={source} />;
}

function ModelEditor({
  url,
  path,
  source,
}: Pick<PluginFileOpenerProps, "path" | "source"> & { url: string }) {
  const name = path.split(/[\\/]/).at(-1) ?? path;
  const extension = name.split(".").at(-1)!.toLowerCase();
  const baseName = name.slice(0, -extension.length - 1);
  const [file] = useState(() => openFile(url, extension));
  const { view } = file;
  const state = useSyncExternalStore(view.subscribe, view.getState);
  const { isReady, selected } = state;
  const rpc = useRpc<typeof rpcContract>();
  const composer = useComposer();
  const stage = useRef<HTMLDivElement>(null);
  const partList = useRef<HTMLUListElement>(null);
  const [canWrite, setCanWrite] = useState(file.canWrite);
  const [busy, setBusy] = useState<"saving" | "recording" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [isConflict, setIsConflict] = useState(false);
  const [showParts, setShowParts] = useState(true);
  const canSave = canWrite && !state.isLossy;

  /** Runs one load, save or export and says what went wrong. `false` means the file on disk is newer. */
  const attempt = async (
    work: () => Promise<boolean | void>,
    label: typeof busy = null,
  ) => {
    if (label) setBusy(label);
    let problem: string | null = null;
    const result = await work().catch((error: unknown) => {
      const text = error instanceof Error ? error.message : String(error);
      problem = text.replace(/^HTTP \d+: /, "");
    });
    if (result === false)
      problem = "The agent changed this file. You have unsaved edits.";
    setIsConflict(result === false);
    setNotice(problem);
    if (label) setBusy(null);
  };
  const refresh = (force = false) => attempt(() => file.refresh(force));
  const save = () =>
    attempt(
      () =>
        file.save((base64, expectedSha256) =>
          rpc.call("save", { path, source, base64, expectedSha256 }),
        ),
      "saving",
    );
  const downloadCopy = () =>
    attempt(async () => {
      const glb = await file.inTurn(() => view.exportGlb(false));
      const type = "model/gltf-binary";
      await download(`${baseName}.glb`, new Blob([glb], { type }));
    }, "saving");
  const spin = () =>
    attempt(async () => {
      const video = await file.inTurn(() => view.recordSpin());
      const type = video.type.includes("mp4") ? "mp4" : "webm";
      await download(`${baseName}-spin.${type}`, video);
    }, "recording");

  useEffect(() => {
    file.attach(stage.current!);
    void refresh();
    rpc.call("canSave", { path, source }).then(
      (can) => setCanWrite((file.canWrite = can)),
      () => {},
    );
    return () => file.detach();
    // oxlint-disable-next-line react/exhaustive-deps -- the rest belongs to `file`, and `ModelTab` never swaps that
  }, [file]);
  useRealtime(TURN_ENDED, (payload) => {
    if ((payload as { threadId: string }).threadId === source.threadId)
      void refresh();
  });

  // A part picked in the 3D view can be far down the list.
  useEffect(() => {
    partList.current
      ?.querySelector("[aria-pressed=true]")
      ?.scrollIntoView({ block: "nearest" });
  }, [selected?.id]);

  /** Puts the part into the chat box as a pill. The agent reads the file, so edits are saved first. */
  const ask = async () => {
    if (!selected) return;
    if (state.dirty && canSave) await save();
    const label = selected.name.slice(0, 80);
    const id = JSON.stringify({
      file:
        source.kind === "thread-storage"
          ? `$ROOM_THREAD_STORAGE/${path}`
          : path,
      part: selected.name.slice(0, 500),
      size: measures(selected.size),
      center: selected.center.map(round).join(", "),
      color: selected.look?.color ?? null,
      isUnsaved: view.getState().dirty,
    });
    composer.replace(({ text, mentions }) => {
      const before = text === "" || /\s$/u.test(text) ? text : `${text} `;
      const from = before.length;
      const to = from + label.length;
      const pill = {
        kind: "plugin",
        pluginId: "editor-3d",
        provider: "part",
        label,
        icon: null,
      } as const;
      return {
        text: `${before}${label} `,
        mentions: [...mentions, { ...pill, id, from, to }],
      };
    });
    composer.focus();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const target = event.target as Element;
    if (!isReady || busy || target.closest("input,[role=menu]")) return;
    const key = event.key.toLowerCase();
    const command = event.metaKey || event.ctrlKey;
    const tools: Record<string, Tool> = {
      g: "translate",
      r: "rotate",
      s: "scale",
    };
    if (command && key === "z") view.travel(event.shiftKey ? 1 : -1);
    else if (command && key === "s") void (canSave && state.dirty && save());
    else if (command || event.altKey) return;
    else if (event.shiftKey && key === "d") view.duplicate();
    else if (key === "x" || key === "delete" || key === "backspace")
      view.remove();
    else if (key === "escape" && selected) view.selectById(null);
    else if (tools[key]) view.setTool(tools[key]);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-background"
      onKeyDown={onKeyDown}
    >
      <div className="flex h-9 shrink-0 items-center gap-0.5 bg-surface-raised pr-1.5 pl-4">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-sm">
          <span className="truncate font-medium">{name}</span>
          {state.dirty ? (
            <span
              className="size-1.5 shrink-0 rounded-full bg-primary"
              aria-label="Unsaved changes"
            />
          ) : null}
        </div>
        {state.animated ? (
          <ToolButton
            glyph={state.playing ? "pause" : "play"}
            label={state.playing ? "Stop animation" : "Play animation"}
            onClick={() => view.setPlaying(!state.playing)}
          />
        ) : null}
        <ToolButton
          glyph="undo"
          label="Undo"
          disabled={!state.canUndo || busy !== null}
          onClick={() => view.travel(-1)}
        />
        <ToolButton
          glyph="redo"
          label="Redo"
          disabled={!state.canRedo || busy !== null}
          onClick={() => view.travel(1)}
        />
        <ToolButton
          glyph="video"
          label="Make a spin video"
          disabled={!isReady || busy !== null}
          onClick={() => void spin()}
        />
        <Button
          size="sm"
          className="ml-1 h-6 px-2.5"
          variant={canSave && state.dirty ? "default" : "secondary"}
          disabled={!isReady || busy !== null || (canSave && !state.dirty)}
          aria-description={
            state.isLossy
              ? "Your file holds data this editor can't keep, so it stays as it is."
              : undefined
          }
          onClick={() => void (canSave ? save() : downloadCopy())}
        >
          {busy === "saving" ? "Saving…" : canSave ? "Save" : "Download .glb"}
        </Button>
      </div>
      {notice ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-xs">
          <span className="min-w-0 flex-1" role="alert">
            {notice}
          </span>
          {isConflict || !isReady ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void refresh(true)}
            >
              {isReady ? "Load the new version" : "Try again"}
            </Button>
          ) : null}
          {isReady ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void downloadCopy()}
            >
              Download a copy
            </Button>
          ) : null}
        </div>
      ) : null}

      <div
        className="relative min-h-0 flex-1 outline-none"
        tabIndex={0}
        aria-label={`3D view of ${name}`}
      >
        <div
          ref={stage}
          inert={busy !== null}
          className="absolute inset-0 bg-background"
        />
        {isReady || notice ? null : (
          <div
            className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground"
            role="status"
          >
            Opening {name}…
          </div>
        )}
        {busy === "recording" ? (
          <div
            className={cn(
              card,
              "absolute bottom-3 left-1/2 -translate-x-1/2 px-3 py-1.5 text-xs",
            )}
            role="status"
          >
            Recording one turn…
          </div>
        ) : isReady ? (
          <>
            <div
              className={cn(
                card,
                "absolute top-3 left-3 flex flex-col gap-0.5 p-1",
              )}
            >
              <ToolButton
                glyph="translate"
                label="Move (G)"
                active={state.tool === "translate"}
                onClick={() => view.setTool("translate")}
              />
              <ToolButton
                glyph="rotate"
                label="Rotate (R)"
                active={state.tool === "rotate"}
                onClick={() => view.setTool("rotate")}
              />
              <ToolButton
                glyph="scale"
                label="Scale (S)"
                active={state.tool === "scale"}
                onClick={() => view.setTool("scale")}
              />
              <div className="mx-1 my-0.5 h-px bg-border" />
              <DropdownMenu>
                <DropdownMenuTrigger
                  className={toolClass}
                  aria-label="Add a shape"
                  title="Add a shape"
                >
                  <Glyph name="add" />
                </DropdownMenuTrigger>
                <DropdownMenuContent side="right" align="start">
                  {(Object.keys(SHAPES) as Shape[]).map((shape) => (
                    <DropdownMenuItem
                      key={shape}
                      onSelect={() => view.addShape(shape)}
                    >
                      {shape}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              <ToolButton
                glyph="duplicate"
                label="Duplicate (Shift D)"
                disabled={!selected?.canDetach}
                onClick={() => view.duplicate()}
              />
              <ToolButton
                glyph="remove"
                label="Delete (X)"
                disabled={!selected?.canDetach}
                onClick={() => view.remove()}
              />
            </div>

            <div
              className={cn(
                card,
                "absolute top-3 right-3 flex max-h-[45%] w-40 flex-col overflow-hidden text-xs",
              )}
            >
              <button
                type="button"
                className="flex shrink-0 cursor-pointer justify-between px-2.5 py-1.5 text-muted-foreground hover:text-foreground"
                aria-expanded={showParts}
                onClick={() => setShowParts(!showParts)}
              >
                <span>
                  {state.parts.length === 1
                    ? "1 part"
                    : `${state.parts.length} parts`}
                </span>
                <span>{state.triangles.toLocaleString("en-US")} tris</span>
              </button>
              {showParts ? (
                <ul
                  ref={partList}
                  className="min-h-0 overflow-y-auto px-1 pb-1"
                >
                  {state.parts.slice(0, 500).map((part) => (
                    <li key={part.id}>
                      <button
                        type="button"
                        aria-pressed={part.id === selected?.id}
                        style={{
                          paddingLeft: 8 + Math.min(part.depth, 6) * 10,
                        }}
                        className="block w-full cursor-pointer truncate rounded-md py-1 pr-2 text-left hover:bg-state-hover aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                        onClick={() => view.selectById(part.id)}
                      >
                        {part.name}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>

            {selected ? (
              <div
                className={cn(
                  card,
                  "absolute inset-x-3 bottom-3 mx-auto flex max-w-lg flex-col gap-2 p-2.5",
                )}
              >
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium">
                      {selected.name}
                    </div>
                    <div className="truncate text-xs text-muted-foreground tabular-nums">
                      {measures(selected.size)}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => void ask()}
                  >
                    Ask the agent
                  </Button>
                </div>
                {selected.look ? (
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                    <input
                      type="color"
                      aria-label="Color"
                      value={selected.look.color}
                      onChange={(event) =>
                        view.setLook({ color: event.target.value })
                      }
                      className="size-6 shrink-0 cursor-pointer appearance-none rounded-md border border-border bg-transparent p-0 [&::-webkit-color-swatch]:rounded-md [&::-webkit-color-swatch]:border-0 [&::-webkit-color-swatch-wrapper]:p-0"
                    />
                    <Amount
                      label="Metal"
                      value={selected.look.metalness}
                      onChange={(metalness) => view.setLook({ metalness })}
                    />
                    <Amount
                      label="Rough"
                      value={selected.look.roughness}
                      onChange={(roughness) => view.setLook({ roughness })}
                    />
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="pointer-events-none absolute inset-x-0 bottom-4 text-center text-xs text-muted-foreground">
                Click a part to edit it or ask the agent about it
              </div>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.fileOpener({
    id: "model",
    title: "3D Editor",
    extensions: ["glb", "gltf", "obj", "stl"],
    component: ModelTab,
  });
});
