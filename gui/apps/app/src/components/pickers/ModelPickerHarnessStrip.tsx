import {
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  closestCenter,
  DndContext,
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type Modifier,
} from "@dnd-kit/core";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useUpdateGeneralSettings } from "@/hooks/mutations/settings-mutations";
import { useSystemConfig, useSystemProviders } from "@/hooks/queries/system-queries";
import {
  arrayMove,
  horizontalListSortingStrategy,
  SortableContext,
  sortableTranslate,
  useSortable,
} from "@/lib/sortable";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import type { ProviderPickerOption } from "./model-brand-prefix";

/** Fades a scroll area's edge only while more content is hidden past it. */
export function useEdgeFade(
  ref: RefObject<HTMLElement | null>,
  axis: "x" | "y",
) {
  const [fade, setFade] = useState({ start: false, end: false });
  const measure = () => {
    const el = ref.current;
    if (!el) return;
    const at = axis === "x" ? el.scrollLeft : el.scrollTop;
    const size = axis === "x" ? el.clientWidth : el.clientHeight;
    const full = axis === "x" ? el.scrollWidth : el.scrollHeight;
    const start = at > 2;
    const end = at + size < full - 2;
    setFade((f) => (f.start === start && f.end === end ? f : { start, end }));
  };
  useLayoutEffect(measure);
  const fadePx = axis === "x" ? 8 : 28;
  const mask = `linear-gradient(to ${axis === "x" ? "right" : "bottom"}, transparent, #000 ${fade.start ? fadePx : 0}px, #000 calc(100% - ${fade.end ? fadePx : 0}px), transparent)`;
  return { measure, style: { maskImage: mask, WebkitMaskImage: mask } };
}

const dragAlongRow: Modifier[] = [({ transform }) => ({ ...transform, y: 0 })];

/** Saves a dragged harness order as the picker's custom order (Settings → Harness). */
function useHarnessReorder(options: readonly ProviderPickerOption[]) {
  const settings = useSystemConfig().data?.generalSettings;
  const serverIds = (useSystemProviders().data ?? []).map((p) => p.id);
  const update = useUpdateGeneralSettings();
  // Shows the new order until the server's list catches up.
  const [pending, setPending] = useState<{
    base: readonly ProviderPickerOption[];
    ids: string[];
  } | null>(null);
  const ids =
    pending?.base === options ? pending.ids : options.map((o) => o.value);
  const ordered = ids.flatMap((id) => options.find((o) => o.value === id) ?? []);
  const reorder = (from: string, to: string) => {
    if (settings === undefined) return;
    const moved = arrayMove(ids, ids.indexOf(from), ids.indexOf(to));
    setPending({ base: options, ids: moved });
    // Harnesses this picker doesn't show keep their saved spots after it.
    const rest = [...(settings.customProviderOrder ?? []), ...serverIds].filter(
      (id, i, all) => !moved.includes(id) && all.indexOf(id) === i,
    );
    update.mutate(
      { ...settings, customProviderOrder: [...moved, ...rest] },
      { onError: () => setPending(null) },
    );
  };
  return { ordered, ids, reorder, canReorder: settings !== undefined };
}

function revealHarness(
  button: HTMLButtonElement | null,
  inline: ScrollLogicalPosition,
) {
  button?.scrollIntoView({ block: "nearest", inline, behavior: "instant" });
}

type Indicator = { label: string; count: number } | null;

/** Harness icons in one row that scrolls sideways; the open harness shows its name. Drag one to reorder. */
export function ModelPickerHarnessStrip({
  options,
  activeId,
  activeButtonRef,
  onSelect,
  disabledOtherReason,
  indicatorFor,
  children,
}: {
  options: readonly ProviderPickerOption[];
  indicatorFor?: (providerId: string) => Indicator;
  activeId: string;
  activeButtonRef: RefObject<HTMLButtonElement | null>;
  onSelect: (id: string) => void;
  disabledOtherReason?: string | undefined;
  children: ReactNode;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const { measure, style } = useEdgeFade(viewportRef, "x");
  const { ordered, ids, reorder, canReorder } = useHarnessReorder(options);
  // The mouse lets go over the dragged icon, which would select it.
  const draggedRef = useRef(false);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 4 } }),
    // A long press, so a swipe still scrolls the row.
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 6 } }),
  );
  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    setTimeout(() => (draggedRef.current = false));
    if (over && active.id !== over.id) reorder(String(active.id), String(over.id));
  };

  useLayoutEffect(() => {
    revealHarness(activeButtonRef.current, "nearest");
  }, [activeButtonRef, activeId, options.length]);

  return (
    <TooltipProvider delayDuration={250}>
      <div
        role="group"
        aria-label="Harnesses"
        className="flex shrink-0 items-center gap-1 p-1.5 pb-0.5"
      >
        <div
          ref={viewportRef}
          onScroll={measure}
          onWheel={(event) => {
            // A plain mouse wheel scrolls the row sideways too.
            if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
              event.currentTarget.scrollLeft += event.deltaY;
            }
          }}
          style={style}
          className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={dragAlongRow}
            onDragStart={() => (draggedRef.current = true)}
            onDragCancel={() => setTimeout(() => (draggedRef.current = false))}
            onDragEnd={handleDragEnd}
          >
            <SortableContext items={ids} strategy={horizontalListSortingStrategy}>
              {ordered.map((option) => (
                <HarnessButton
                  key={option.value}
                  option={option}
                  active={option.value === activeId}
                  indicator={option.value !== activeId ? indicatorFor?.(option.value) : null}
                  activeButtonRef={activeButtonRef}
                  canReorder={canReorder && options.length > 1}
                  disabledReason={
                    option.value === activeId ? undefined : disabledOtherReason
                  }
                  onSelect={(value) => {
                    if (!draggedRef.current) onSelect(value);
                  }}
                />
              ))}
            </SortableContext>
          </DndContext>
        </div>
        {children}
      </div>
    </TooltipProvider>
  );
}

function HarnessButton({
  option: { value, label, icon: Logo },
  indicator,
  active,
  activeButtonRef,
  canReorder,
  disabledReason,
  onSelect,
}: {
  option: ProviderPickerOption;
  indicator: Indicator | undefined;
  active: boolean;
  activeButtonRef: RefObject<HTMLButtonElement | null>;
  canReorder: boolean;
  disabledReason?: string | undefined;
  onSelect: (id: string) => void;
}) {
  const description = indicator ? `${label} · ${indicator.label}` : label;
  const isDisabled = !active && Boolean(disabledReason);
  // Only pointer listeners: Enter and Space still pick the harness.
  const { setNodeRef, listeners, transform, transition, isDragging } =
    useSortable({ id: value, disabled: !canReorder || isDisabled });
  const button = (
    <button
      type="button"
      ref={(node) => {
        setNodeRef(node);
        if (active) activeButtonRef.current = node;
      }}
      aria-label={description}
      aria-pressed={active}
      disabled={isDisabled}
      {...(isDisabled ? {} : listeners)}
      style={{ transform: sortableTranslate(transform), transition }}
      onFocus={(event) => revealHarness(event.currentTarget, "nearest")}
      onMouseDown={(event) => {
        if (isDisabled) return;
        // dnd-kit skips a press that's already default-prevented.
        listeners?.onMouseDown?.(event);
        event.preventDefault();
      }}
      onClick={() => {
        if (!isDisabled) onSelect(value);
      }}
      className={cn(
        "flex h-7 shrink-0 items-center rounded-lg px-1.5 text-xs outline-none pointer-coarse:h-10 pointer-coarse:px-2.5",
        indicator && "relative",
        active
          ? "bg-state-hover font-medium text-foreground"
          : isDisabled
            ? "cursor-not-allowed text-subtle-foreground opacity-45"
            : "text-subtle-foreground hover:bg-state-hover hover:text-foreground focus-visible:bg-state-hover focus-visible:text-foreground",
        isDragging && "relative z-10 cursor-grabbing bg-state-hover",
      )}
    >
      {indicator && (
        <span aria-hidden className={cn("absolute top-0.5 right-0.5 size-1.5 rounded-full ring-2 ring-popover", indicator.count ? "bg-primary" : "bg-warning-text")} />
      )}
      {Logo ? (
        <Logo className="size-4 shrink-0 pointer-coarse:size-5" />
      ) : (
        <span className="w-4 text-center font-medium">
          {label.charAt(0)}
        </span>
      )}
      <span
        className={cn(
          "grid transition-[grid-template-columns,opacity] duration-200 ease-out motion-reduce:transition-none",
          active
            ? "grid-cols-[1fr] opacity-100"
            : "grid-cols-[0fr] opacity-0",
        )}
      >
        <span className="overflow-hidden whitespace-nowrap">
          <span className="pl-1.5 pr-1">{label}</span>
        </span>
      </span>
    </button>
  );
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {isDisabled ? <span className="inline-flex">{button}</span> : button}
      </TooltipTrigger>
      {/* The open harness already shows its name; no tooltip mid-drag. */}
      {active || isDragging ? null : (
        <TooltipContent side="top">
          {isDisabled ? `${description} — ${disabledReason}` : description}
        </TooltipContent>
      )}
    </Tooltip>
  );
}
