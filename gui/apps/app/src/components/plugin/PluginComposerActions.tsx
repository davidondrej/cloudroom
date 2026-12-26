import { useMemo, useState, type ReactNode } from "react";
import type {
  ComposerPlusMenuItem,
  ComposerView,
  PluginComposerApi,
} from "@cloudroom/plugin-sdk";
import { Button } from "@cloudroom/shared-ui/button";
import { COARSE_POINTER_PROMPT_ICON_ACTION_BUTTON_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@cloudroom/shared-ui/popover";
import { appToast } from "@/components/ui/app-toast";
import {
  recordPluginComposerActionUse,
  usePluginComposerActionUsage,
} from "@/lib/plugins/action-usage";
import { useComposer, useComposerView } from "@/lib/plugins/composer";
import type {
  ResolvedComposerAction,
  ResolvedComposerMenuItem,
} from "@/lib/plugins/resolvers";
import {
  useResolvedComposerActions,
  useResolvedComposerSendMenuItems,
} from "./composer-slot-hooks";
import { PluginIcon } from "./PluginIcon";
import { PluginSlotMount } from "./PluginSlotMount";
import {
  composerScopeIdentity,
  useOptionalPluginComposerView,
} from "./plugin-composer-host";
import { formatPluginError } from "./plugin-runtime-helpers";

const MAX_INLINE_ACTION_PLUGINS = 3;

interface ActionPluginBucket {
  readonly pluginId: string;
  readonly firstIndex: number;
  readonly entries: ResolvedComposerAction[];
}

export type PluginComposerMenuContribution = ResolvedComposerMenuItem;

export interface PluginComposerMenuSelection {
  restoreComposerFocus(): void;
  selectedElement: Element | null;
}

function groupAndRankActions(
  contributions: readonly ResolvedComposerAction[],
  usageByPlugin: Readonly<Record<string, number>>,
): ActionPluginBucket[] {
  const buckets = new Map<string, ActionPluginBucket>();
  for (let idx = 0; idx < contributions.length; idx += 1) {
    const entry = contributions[idx];
    const existing = buckets.get(entry.pluginId);
    if (existing) {
      existing.entries.push(entry);
    } else {
      buckets.set(entry.pluginId, {
        pluginId: entry.pluginId,
        firstIndex: idx,
        entries: [entry],
      });
    }
  }

  return Array.from(buckets.values()).sort((a, b) => {
    const countDiff =
      (usageByPlugin[b.pluginId] ?? 0) - (usageByPlugin[a.pluginId] ?? 0);
    return countDiff !== 0 ? countDiff : a.firstIndex - b.firstIndex;
  });
}

function sortByFrozenPluginOrder(
  buckets: readonly ActionPluginBucket[],
  frozenOrder: readonly string[],
): ActionPluginBucket[] {
  const rank = new Map<string, number>();
  frozenOrder.forEach((id, position) => rank.set(id, position));

  return [...buckets].sort((a, b) => {
    const posA = rank.get(a.pluginId) ?? Number.MAX_SAFE_INTEGER;
    const posB = rank.get(b.pluginId) ?? Number.MAX_SAFE_INTEGER;
    return posA !== posB ? posA - posB : a.firstIndex - b.firstIndex;
  });
}

function ComposerActionBucket({
  bucket,
  placement,
  scopeKey,
}: {
  bucket: ActionPluginBucket;
  placement: "inline" | "overflow";
  scopeKey: string;
}) {
  return (
    <div
      data-plugin-composer-action-plugin={bucket.pluginId}
      data-plugin-composer-action-placement={placement}
      className={
        placement === "inline"
          ? "contents"
          : "flex min-w-0 flex-wrap items-center gap-1 rounded-sm px-1 py-0.5"
      }
      onClickCapture={() => recordPluginComposerActionUse(bucket.pluginId)}
    >
      {bucket.entries.map(({ key, pluginId, customizationId, action }) => {
        const ActionControl = action.component;
        return (
          <div
            key={`${key}/${scopeKey}`}
            data-plugin-composer-action=""
            className="flex h-9 max-h-9 shrink-0 items-center overflow-hidden"
          >
            <PluginSlotMount
              pluginId={pluginId}
              slotKind="composerAction"
              slotId={`${customizationId}/${action.id}`}
              crashFallback={<></>}
            >
              <ActionControl />
            </PluginSlotMount>
          </div>
        );
      })}
    </div>
  );
}

function ComposerActionBar({
  contributions,
  scopeKey,
}: {
  contributions: readonly ResolvedComposerAction[];
  scopeKey: string;
}) {
  const usageCounts = usePluginComposerActionUsage();
  const rankedBuckets = useMemo(
    () => groupAndRankActions(contributions, usageCounts),
    [contributions, usageCounts],
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const [frozenPluginIds, setFrozenPluginIds] = useState<
    readonly string[] | null
  >(null);

  const displayedBuckets = useMemo(() => {
    if (!menuOpen || frozenPluginIds === null) return rankedBuckets;
    return sortByFrozenPluginOrder(rankedBuckets, frozenPluginIds);
  }, [frozenPluginIds, menuOpen, rankedBuckets]);

  const inlineBuckets = displayedBuckets.slice(0, MAX_INLINE_ACTION_PLUGINS);
  const overflowBuckets = displayedBuckets.slice(MAX_INLINE_ACTION_PLUGINS);

  const handleOverflowToggle = (nextOpen: boolean) => {
    setMenuOpen(nextOpen);
    setFrozenPluginIds(
      nextOpen ? rankedBuckets.map((bucket) => bucket.pluginId) : null,
    );
  };

  return (
    <>
      {inlineBuckets.map((bucket) => (
        <ComposerActionBucket
          key={bucket.pluginId}
          bucket={bucket}
          placement="inline"
          scopeKey={scopeKey}
        />
      ))}
      {overflowBuckets.length > 0 ? (
        <Popover open={menuOpen} onOpenChange={handleOverflowToggle}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label="More plugin actions"
              className={cn(
                COARSE_POINTER_PROMPT_ICON_ACTION_BUTTON_CLASS,
                "shrink-0 data-[state=open]:bg-state-active data-[state=open]:text-foreground",
              )}
            >
              <Icon name="MoreHorizontal" className="size-4" />
            </Button>
          </PopoverTrigger>
          <PopoverContent
            data-plugin-composer-action-overflow=""
            aria-label="More plugin actions"
            align="end"
            side="top"
            sideOffset={6}
            mobileTitle="More plugin actions"
            className="max-h-[min(24rem,calc(100dvh-4rem))] w-max max-w-[min(28rem,calc(100vw-2rem))] overflow-y-auto p-1.5"
          >
            <div className="flex flex-col gap-1">
              {overflowBuckets.map((bucket) => (
                <ComposerActionBucket
                  key={bucket.pluginId}
                  bucket={bucket}
                  placement="overflow"
                  scopeKey={scopeKey}
                />
              ))}
            </div>
          </PopoverContent>
        </Popover>
      ) : null}
    </>
  );
}

export function ComposerActionsSlot({
  view,
  children,
  includePluginContributions = true,
}: {
  view?: ComposerView;
  children?: ReactNode;
  includePluginContributions?: boolean;
}) {
  const inheritedView = useOptionalPluginComposerView();
  const activeView = view ?? inheritedView;
  const scopeKind = includePluginContributions
    ? (activeView?.scope.kind ?? null)
    : null;
  const contributions = useResolvedComposerActions(scopeKind);
  const scopeKey = activeView ? composerScopeIdentity(activeView.scope) : null;

  return (
    <>
      {contributions.length > 0 && scopeKey !== null ? (
        <ComposerActionBar contributions={contributions} scopeKey={scopeKey} />
      ) : null}
      {children}
    </>
  );
}

/** Other things to do with the draft than sending it now. Only plugins add any. */
export function ComposerSendMenu() {
  const view = useOptionalPluginComposerView();
  const items = useResolvedComposerSendMenuItems(view?.scope.kind ?? null);
  if (items.length === 0) return null;
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label="More ways to send"
          className="h-8 w-5 rounded-full text-muted-foreground max-md:pointer-coarse:h-10 max-md:pointer-coarse:w-8"
        >
          <Icon name="ChevronDown" className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        side="top"
        aria-label="More ways to send"
        mobileTitle="More ways to send"
      >
        {items.map((contribution) => (
          <PluginComposerMenuEntry
            key={contribution.key}
            contribution={contribution}
          />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function MenuEntryInner({
  pluginId,
  item,
  onSelected,
  className,
  iconClassName,
}: {
  pluginId: string;
  item: ComposerPlusMenuItem;
  onSelected?(selection: PluginComposerMenuSelection): void;
  className?: string;
  iconClassName?: string;
}) {
  "use no memo"; // The compiler can't see that a handle's draft changes: the handle stays the same.
  const composer = useComposer();
  const view = useComposerView();
  const disabledContext = { ...composer, draft: composer.draft, run: view.run };
  const isDisabled =
    typeof item.disabled === "function"
      ? item.disabled(disabledContext)
      : item.disabled;

  const invokeItem = async (): Promise<void> => {
    try {
      await item.run({ composer, view } as { composer: PluginComposerApi });
    } catch (failure) {
      const reason = formatPluginError(failure);
      console.error(
        `[plugin:${pluginId}] composer menu item "${item.id}" failed: ${reason}`,
        failure,
      );
      appToast.error("Plugin action failed", { description: reason });
    }
  };

  return (
    <DropdownMenuItem
      disabled={isDisabled}
      aria-description={item.description}
      className={className}
      onSelect={() => {
        onSelected?.({
          restoreComposerFocus: () => composer.focus(),
          selectedElement: document.activeElement,
        });
        void invokeItem();
      }}
    >
      <PluginIcon
        pluginId={pluginId}
        icon={item.icon ?? null}
        className={iconClassName}
      />
      {item.label}
    </DropdownMenuItem>
  );
}

export function PluginComposerMenuEntry({
  contribution,
  onSelected,
  className,
  iconClassName,
}: {
  contribution: PluginComposerMenuContribution;
  onSelected?(selection: PluginComposerMenuSelection): void;
  className?: string;
  iconClassName?: string;
}) {
  const { key, pluginId, customizationId, item } = contribution;
  return (
    <PluginSlotMount
      key={key}
      pluginId={pluginId}
      slotKind="composerMenuItem"
      slotId={`${customizationId}/${item.id}`}
      crashFallback={<></>}
    >
      <MenuEntryInner
        pluginId={pluginId}
        item={item}
        onSelected={onSelected}
        className={className}
        iconClassName={iconClassName}
      />
    </PluginSlotMount>
  );
}
