import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { definePluginApp, useRoomNavigate, useRealtime, useRpc } from "@cloudroom/plugin-sdk/app";
import { Button } from "@cloudroom/shared-ui/button";
import { HugeiconsIcon } from "@cloudroom/shared-ui/hugeicons-icon";
import { Moon02Icon, Sun03Icon } from "@hugeicons/core-free-icons";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@cloudroom/shared-ui/select";
import { Tabs, TabsList, TabsTrigger } from "@cloudroom/shared-ui/tabs";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import type { PaletteSwatch, ThemeCatalogPayload, rpcContract } from "./server.js";
import { detectBand } from "./src/contrast.js";
import { MockScreenFrame, SCREEN_TABS, type ScreenKind } from "./src/screens.js";
import { ComponentShowcase, OverlayShowcase, StyleSheetGrid, TOKEN_SECTIONS } from "./src/tokens.js";

function SwatchDots({ swatch }: { swatch: PaletteSwatch | null }) {
  if (!swatch) return null;
  const cols = [swatch.canvas, swatch.sidebar, swatch.primary, swatch.accent].filter(Boolean) as string[];
  return (
    <span className="inline-flex items-center gap-0.5">
      {cols.map((c, i) => (
        <span key={i} className="size-2.5 rounded-full border border-border/60" style={{ background: c }} />
      ))}
    </span>
  );
}

function resolveTokensInDom(root: HTMLElement): {
  colors: Map<string, string>;
  surfaceRgb: string;
  sidebarRgb: string;
  typeMeta: { sans: string; mono: string; spacing: string; tracking: string };
} {
  const probe = document.createElement("div");
  probe.style.display = "none";
  root.appendChild(probe);

  const measureColor = (varName: string): string => {
    probe.style.color = "";
    probe.style.color = `var(--${varName})`;
    return getComputedStyle(probe).color || "";
  };

  const colors = new Map<string, string>();
  for (const sec of TOKEN_SECTIONS) {
    for (const tok of sec.tokens) colors.set(tok, measureColor(tok));
  }
  const surfaceRgb = colors.get("canvas") || measureColor("background") || "rgb(255, 255, 255)";
  const sidebarRgb = colors.get("sidebar") || surfaceRgb;
  const rootStyle = getComputedStyle(root);
  const typeMeta = {
    sans: rootStyle.getPropertyValue("--font-sans").trim(),
    mono: rootStyle.getPropertyValue("--font-mono").trim(),
    spacing: rootStyle.getPropertyValue("--spacing").trim(),
    tracking: rootStyle.getPropertyValue("--tracking-normal").trim(),
  };

  probe.remove();
  return { colors, surfaceRgb, sidebarRgb, typeMeta };
}

function ThemePreviewPanel({ subPath }: { subPath?: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useRoomNavigate();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const reqSeqRef = useRef(0);

  const screen: ScreenKind = SCREEN_TABS.some((t) => t.id === subPath) ? (subPath as ScreenKind) : "thread";
  const [catalog, setCatalog] = useState<ThemeCatalogPayload>({ activeThemeId: null, themes: [], revision: 0 });
  const [mode, setMode] = useState<"light" | "dark">(() =>
    typeof document !== "undefined" && document.documentElement.classList.contains("dark") ? "dark" : "light",
  );

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const syncMode = () => setMode(document.documentElement.classList.contains("dark") ? "dark" : "light");
    const mo = new MutationObserver(syncMode);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => mo.disconnect();
  }, []);
  const [switchingTo, setSwitchingTo] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [width, setWidth] = useState(1100);
  const [tokens, setTokens] = useState(() => ({
    colors: new Map<string, string>(),
    surfaceRgb: "rgb(255, 255, 255)",
    sidebarRgb: "rgb(245, 245, 245)",
    typeMeta: { sans: "", mono: "", spacing: "", tracking: "" },
  }));

  const refresh = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    try {
      const next = await rpc.call("themeCatalog", {});
      if (seq === reqSeqRef.current) {
        setCatalog(next);
        setErrMsg(null);
      }
    } catch (err) {
      if (seq === reqSeqRef.current) {
        setErrMsg(err instanceof Error ? err.message : "Failed to load theme catalog");
      }
    }
  }, [rpc]);

  useEffect(() => {
    void refresh();
    const id = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 4000);
    return () => clearInterval(id);
  }, [refresh]);

  useRealtime("theme-preview:changed", () => {
    void refresh();
  });

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const syncSize = () => setWidth(el.clientWidth || 1100);
    syncSize();
    const obs = new ResizeObserver(syncSize);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    if (!rootRef.current) return;
    setTokens(resolveTokensInDom(rootRef.current));
  }, [catalog.activeThemeId, catalog.revision, mode]);

  const pickTheme = async (themeId: string) => {
    setSwitchingTo(themeId);
    setErrMsg(null);
    const seq = ++reqSeqRef.current;
    try {
      const next = await rpc.call("setTheme", { themeId });
      if (seq === reqSeqRef.current) setCatalog(next);
    } catch (err) {
      if (seq === reqSeqRef.current) setErrMsg(err instanceof Error ? err.message : "Failed to switch theme");
    } finally {
      if (seq === reqSeqRef.current) setSwitchingTo(null);
    }
  };

  const toggleMode = () => {
    const next = mode === "dark" ? "light" : "dark";
    const prev = typeof localStorage !== "undefined" ? localStorage.getItem("room.theme") : null;
    try {
      localStorage.setItem("room.theme", next);
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "room.theme",
          oldValue: prev,
          newValue: next,
          storageArea: localStorage,
        }),
      );
    } catch {}
    document.documentElement.classList.toggle("dark", next === "dark");
    document.documentElement.classList.toggle("light", next === "light");
    setMode(next);
  };

  const band = detectBand(width);
  const isMobile = band === "mobile";
  const activeId = switchingTo ?? catalog.activeThemeId ?? "default";
  const activeName = catalog.themes.find((t) => t.id === activeId)?.name ?? "Default";

  return (
    <div ref={rootRef} className="h-full overflow-y-auto overflow-x-hidden bg-canvas text-foreground">
      <div className="sticky top-0 z-20 border-b border-border-seam bg-canvas/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-2 px-4 py-2.5">
          <Tabs value={screen} onValueChange={(v) => navigate.toPluginPanel("preview", { subPath: v })}>
            <TabsList className={cn(isMobile && "w-full")}>
              {SCREEN_TABS.map((tab) => (
                <TabsTrigger key={tab.id} value={tab.id} className={cn("cursor-pointer", isMobile && "flex-1")}>
                  {tab.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>

          <div className="flex items-center gap-2">
            {errMsg ? <span className="text-xs text-destructive">{errMsg}</span> : null}
            <Select value={activeId} onValueChange={(v) => void pickTheme(v)}>
              <SelectTrigger className="h-8 min-w-[180px] text-xs" aria-label="Select theme">
                <SelectValue placeholder="Theme" />
              </SelectTrigger>
              <SelectContent>
                {catalog.themes.map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    <span className="flex items-center gap-2">
                      <SwatchDots swatch={mode === "dark" ? t.dark : t.light} />
                      <span>{t.name}</span>
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button variant="outline" size="icon" onClick={toggleMode} aria-label="Toggle light or dark mode">
              <HugeiconsIcon icon={mode === "dark" ? Sun03Icon : Moon02Icon} size={15} />
            </Button>
          </div>
        </div>
      </div>

      <div className="border-b border-border-seam">
        <div
          className={cn(
            "mx-auto grid max-w-[1440px] items-start",
            isMobile ? "grid-cols-1" : "grid-cols-[minmax(0,1fr)_320px]",
          )}
        >
          <div className="min-w-0 p-4">
            <MockScreenFrame screen={screen} themeName={activeName} mode={mode} width={isMobile ? width - 32 : width - 352} />
          </div>
          <div
            className={cn(
              "space-y-5 p-4",
              !isMobile && "border-l border-border-seam bg-card/40 self-stretch",
            )}
          >
            <section className="space-y-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Overlays</h3>
              <OverlayShowcase />
            </section>
            <section className="space-y-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Components</h3>
              <ComponentShowcase />
            </section>
          </div>
        </div>
      </div>

      <section className="mx-auto max-w-[1440px] space-y-3 px-4 py-6">
        <h3 className="text-sm font-semibold">Style sheet & WCAG contrast</h3>
        <StyleSheetGrid
          resolvedColors={tokens.colors}
          surfaceRgb={tokens.surfaceRgb}
          sidebarRgb={tokens.sidebarRgb}
          typeMeta={tokens.typeMeta}
        />
      </section>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "preview",
    title: "Theme Preview",
    icon: "Palette",
    path: "preview",
    component: ThemePreviewPanel,
  });
});
