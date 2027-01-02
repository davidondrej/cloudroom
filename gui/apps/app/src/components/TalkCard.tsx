import { useEffect, useEffectEvent, useState, type CSSProperties } from "react";
import { useNavigate } from "react-router";
import { Icon } from "@cloudroom/shared-ui/icon";
import { useCorner } from "@cloudroom/shared-ui/lib/corner";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { getSettingsSectionRoutePath } from "@/components/settings/settings-sections";
import { useUpdateKeyboardSettings } from "@/hooks/mutations/settings-mutations";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { getRoomDesktopInfo } from "@/lib/room-desktop";
import {
  browserPlatform,
  setCommandShortcutOverride,
  talkKeyShortcut,
} from "@/lib/settings/shortcuts";

// "From Any App" at the top right, once: it turns on the talk bar's key (docs/scopes/talk-bar.md, corner-cards.md).
// Nobody gets the key without it, since it listens over every app. It stays until they pressed the key once.
/** Asks after Wrapped (20 s) and before Loops (22 s), matching its priority in CORNER_CARDS. */
const WAIT_MS = 21_000;

const KEYS = {
  macos: { key: "MetaRight", name: "right ⌘" },
  windows: { key: "ControlMeta", name: "Ctrl + Win" },
} as const;
export type TalkCardPlatform = keyof typeof KEYS;
/** Windows joins once somebody tried the key on a real PC. Linux can't hold a key over other apps. */
const READY: readonly string[] = ["macos"] satisfies TalkCardPlatform[];

export function TalkCard() {
  const desktop = getRoomDesktopInfo();
  const platform = desktop?.platform;
  const navigate = useNavigate();
  const config = useSystemConfig().data;
  const { mutate } = useUpdateKeyboardSettings();
  const [hasWaited, setHasWaited] = useState(false);
  /** Turned on here, and not pressed yet. */
  const [isOn, setIsOn] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setHasWaited(true), WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  // A key they picked or cleared in Settings is their answer already.
  const isNew =
    config !== undefined &&
    !config.keybindingOverrides.some(({ command }) => command === "talkBar.open");
  const isWanted =
    platform !== undefined && READY.includes(platform) && hasWaited && (isNew || isOn);
  const corner = useCorner("talk", isWanted ? "" : null);
  const finish = (answer: "opened" | "closed") => {
    corner?.answer(answer);
    setIsOn(false);
  };

  const onFirstPress = useEffectEvent(() => finish("opened"));
  const waitingForPress = isOn && corner !== null;
  useEffect(() => {
    if (!waitingForPress) return;
    return desktop?.talkBar?.onAction((action) => {
      if (action.type === "open") onFirstPress();
    });
  }, [desktop, waitingForPress]);

  if (!corner || !config) return null;
  return (
    <TalkCardView
      platform={platform as TalkCardPlatform}
      isOn={isOn}
      className={corner.className}
      style={corner.style}
      onTurnOn={() => {
        setIsOn(true);
        mutate(
          setCommandShortcutOverride(
            config.defaultKeybindings,
            config.keybindingOverrides,
            "talkBar.open",
            talkKeyShortcut(KEYS[platform as TalkCardPlatform].key),
            true,
            browserPlatform(),
          ),
          { onError: () => setIsOn(false) },
        );
      }}
      onPickKey={() => {
        finish("opened");
        void navigate(getSettingsSectionRoutePath("keyboard"));
      }}
      onClose={() => finish(isOn ? "opened" : "closed")}
    />
  );
}

const CSS = `
@keyframes cr-talk-press { 0%, 55%, 100% { transform: translateY(0); } 65%, 90% { transform: translateY(5px); } }
@media (prefers-reduced-motion: reduce) { [data-talk-key] { animation: none !important; } }
`;
const KEY = "flex h-[54px] shrink-0 items-end rounded-[12px] px-[9px] pb-[7px] text-[16px]";
const PLAIN = "border border-[#0a0a0a]/10 bg-[#fffdf6] text-[#0a0a0a]/35 shadow-[0_4px_0_#dcd5c1]";
const LIT =
  "justify-center bg-[#0a0a0a] pb-0 text-[#BFFF00] items-center shadow-[0_0_0_4px_rgba(191,255,0,.85),0_10px_26px_rgba(0,0,0,.28)]";

/** The keyboard's bottom row, with the keys to hold lit up. */
function KeyArt({ platform, isOn }: { platform: TalkCardPlatform; isOn: boolean }) {
  const press = isOn ? { animation: "cr-talk-press 1.8s ease-in-out infinite" } : undefined;
  const isMac = platform === "macos";
  return (
    <span aria-hidden="true" className={cn("pointer-events-none absolute -right-[30px] flex origin-bottom-right -rotate-[14deg] flex-col gap-[9px]", isMac ? "bottom-[20px]" : "bottom-[24px]")}>
      <span className="ml-[26px] flex gap-[6px]">
        {(isMac ? ["<", ">", "?"] : ["Z", "X", "C"]).map((name) => (
          <span key={name} className={cn(KEY, PLAIN, "w-[54px]")}>{name}</span>
        ))}
      </span>
      <span className="flex gap-[6px]">
        {isMac ? (
          <>
            <span className={cn(KEY, PLAIN, "w-[34px]")} />
            <span data-talk-key="" style={press} className={cn(KEY, LIT, "w-[76px] text-[27px]")}>⌘</span>
            <span className={cn(KEY, PLAIN, "w-[54px]")}>⌥</span>
          </>
        ) : (
          <>
            <span data-talk-key="" style={press} className={cn(KEY, LIT, "w-[68px] text-[19px] font-semibold tracking-[-0.02em]")}>Ctrl</span>
            <span data-talk-key="" style={press} className={cn(KEY, LIT, "ml-[4px] w-[56px]")}>
              <span className="grid grid-cols-2 gap-[2px]">
                {[0, 1, 2, 3].map((pane) => <span key={pane} className="size-[9px] bg-current" />)}
              </span>
            </span>
            <span className={cn(KEY, PLAIN, "ml-[4px] w-[54px] text-[13px]")}>Alt</span>
          </>
        )}
      </span>
    </span>
  );
}

export function TalkCardView({ platform, isOn, className, style, onTurnOn, onPickKey, onClose }: {
  platform: TalkCardPlatform;
  isOn: boolean;
  className?: string;
  style?: CSSProperties;
  onTurnOn: () => void;
  onPickKey: () => void;
  onClose: () => void;
}) {
  const { name } = KEYS[platform];
  return (
    <section
      aria-label="Talk from any app"
      data-testid="talk-card"
      style={style}
      className={cn(
        "h-[176px] w-[340px] overflow-hidden rounded-[10px] bg-[#F5F0E1] px-4 pt-[26px] text-[#0a0a0a] shadow-[0_18px_50px_rgba(0,0,0,.65),0_2px_8px_rgba(0,0,0,.5)]",
        className,
      )}
    >
      <style>{CSS}</style>
      <KeyArt platform={platform} isOn={isOn} />
      <span className="relative block font-mono text-[10px] tracking-[0.16em] text-[#0a0a0a]/65 uppercase">
        {isOn ? "It's on. Try it" : `Hold ${name} to talk`}
      </span>
      <span className="relative mt-2 block text-[27px] leading-[1.05] font-extrabold tracking-[-0.045em]">
        {isOn ? <>Now hold<br />{name}</> : <>From<br />Any App</>}
      </span>
      {isOn ? (
        <button
          type="button"
          onClick={onPickKey}
          className="absolute bottom-4 left-4 flex h-8 cursor-pointer items-center rounded-[7px] border border-[#0a0a0a]/20 bg-[#F5F0E1] px-3 text-[13px] font-semibold hover:bg-[#ebe5d3]"
        >
          Use another key
        </button>
      ) : (
        <button
          type="button"
          onClick={onTurnOn}
          className="absolute bottom-4 left-4 flex h-8 cursor-pointer items-center gap-[7px] rounded-[7px] bg-[#0a0a0a] px-3.5 text-[13px] font-semibold text-[#F5F0E1] hover:bg-[#262626]"
        >
          <Icon name="Mic" className="size-3.5" aria-hidden="true" />
          Turn on
        </button>
      )}
      <button
        type="button"
        aria-label="Dismiss"
        onClick={onClose}
        className="absolute top-[22px] right-3 flex size-6 cursor-pointer items-center justify-center rounded bg-[#F5F0E1] hover:bg-[#e6dfcb]"
      >
        <Icon name="X" className="size-3.5" aria-hidden="true" />
      </button>
    </section>
  );
}
