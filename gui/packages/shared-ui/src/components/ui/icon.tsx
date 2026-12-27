import {
  Component,
  createContext,
  useContext,
  useEffect,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import { HugeiconsIcon, type IconSvgElement } from "./hugeicons-icon";
import {
  Alert02Icon,
  AlertCircleIcon,
  Archive03Icon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  BubbleChatIcon,
  Bug01Icon,
  Cancel01Icon,
  CancelCircleIcon,
  CheckListIcon,
  CheckmarkCircle02Icon,
  CircleIcon,
  ComputerTerminal01Icon,
  Copy01Icon,
  DashedLineCircleIcon,
  Download01Icon,
  FilterHorizontalIcon,
  FolderAddIcon,
  FolderExportIcon,
  FolderGitTwoIcon,
  Folder02Icon,
  FolderSyncIcon,
  FolderUnknownIcon,
  HelpCircleIcon,
  InformationCircleIcon,
  Loading03Icon,
  MessageQuestionIcon,
  Search01Icon,
  SidebarLeftIcon,
  SlidersHorizontalIcon,
  SourceCodeIcon,
  Target02Icon,
  Tick02Icon,
  ToolboxIcon,
  ToolCaseIcon,
  UserAdd01Icon,
  UnavailableIcon,
  WorkflowCircle03Icon,
  ZapIcon,
} from "@hugeicons/core-free-icons";
import { cn } from "../../lib/utils";
import {
  EXTENDED_ICON_NAMES,
  getAppIcon,
  getExtendedIcons,
  subscribeAppIcons,
  subscribeExtendedIcons,
  type ExtendedIconName,
} from "./icon-registry";
import {
  SoftBotIcon,
  SoftEditIcon,
  SoftFolderIcon,
  SoftMoreIcon,
  SoftNewThreadIcon,
  SoftSendIcon,
  SoftSettingsIcon,
  SoftTrashIcon,
} from "./icon-soft";

const SectionAddStrokeRoundedIcon: IconSvgElement = [
  [
    "path",
    {
      d: "M2 3.4C2 2.24173 2.24173 2 3.4 2H20.6C21.7583 2 22 2.24173 22 3.4V4.6C22 5.75827 21.7583 6 20.6 6H3.4C2.24173 6 2 5.75827 2 4.6V3.4Z",
      stroke: "currentColor",
      strokeLinecap: "round",
      strokeWidth: "1.5",
      key: "0",
    },
  ],
  [
    "path",
    {
      d: "M2 11.4C2 10.2417 2.24173 10 3.4 10H10.6C11.7583 10 12 10.2417 12 11.4V12.6C12 13.7583 11.7583 14 10.6 14H3.4C2.24173 14 2 13.7583 2 12.6V11.4Z",
      stroke: "currentColor",
      strokeLinecap: "round",
      strokeWidth: "1.5",
      key: "1",
    },
  ],
  [
    "path",
    {
      d: "M2 19.4C2 18.2417 2.24173 18 3.4 18H10.6C11.7583 18 12 18.2417 12 19.4V20.6C12 21.7583 11.7583 22 10.6 22H3.4C2.24173 22 2 21.7583 2 20.6V19.4Z",
      stroke: "currentColor",
      strokeLinecap: "round",
      strokeWidth: "1.5",
      key: "2",
    },
  ],
  [
    "path",
    {
      d: "M18 13V21M22 17H14",
      stroke: "currentColor",
      strokeLinecap: "round",
      strokeWidth: "1.5",
      key: "3",
    },
  ],
];

const CORE_ICON_MAP = {
  AlertCircle: AlertCircleIcon,
  AlertTriangle: Alert02Icon,
  Archive: Archive03Icon,
  Bot: SoftBotIcon,
  Bug: Bug01Icon,
  Check: Tick02Icon,
  ChevronDown: ArrowDown01Icon,
  ChevronLeft: ArrowLeft01Icon,
  ChevronRight: ArrowRight01Icon,
  Circle: CircleIcon,
  CircleCheck: CheckmarkCircle02Icon,
  CircleQuestion: HelpCircleIcon,
  CircleX: CancelCircleIcon,
  ClosePluginPane: Cancel01Icon,
  CloseThreadPane: Cancel01Icon,
  Code: SourceCodeIcon,
  ComputerTerminal01: ComputerTerminal01Icon,
  Copy: Copy01Icon,
  Download: Download01Icon,
  Edit: SoftEditIcon,
  FilterHorizontal: FilterHorizontalIcon,
  Folder: SoftFolderIcon,
  FolderExport: FolderExportIcon,
  FolderGit: FolderGitTwoIcon,
  FolderPlus: FolderAddIcon,
  FolderSync: FolderSyncIcon,
  FolderUnknown: FolderUnknownIcon,
  Folder02: Folder02Icon,
  Info: InformationCircleIcon,
  ListTodo: CheckListIcon,
  Loading: Loading03Icon,
  MessageQuestion: MessageQuestionIcon,
  MessageCirclePlus: SoftNewThreadIcon,
  MessageSquarePlus: SoftNewThreadIcon,
  MessageSquare: BubbleChatIcon,
  MoreHorizontal: SoftMoreIcon,
  PanelLeft: SidebarLeftIcon,
  Search: Search01Icon,
  SectionAdd: SectionAddStrokeRoundedIcon,
  Send: SoftSendIcon,
  Settings: SoftSettingsIcon,
  SlidersHorizontal: SlidersHorizontalIcon,
  Spinner: DashedLineCircleIcon,
  Target: Target02Icon,
  Terminal: ComputerTerminal01Icon,
  Toolbox: ToolboxIcon,
  ToolCase: ToolCaseIcon,
  Trash2: SoftTrashIcon,
  Unavailable: UnavailableIcon,
  UserRoundPlus: UserAdd01Icon,
  Workflow: WorkflowCircle03Icon,
  X: Cancel01Icon,
  Zap: ZapIcon,
} as const satisfies Record<string, IconSvgElement>;

type CoreIconName = keyof typeof CORE_ICON_MAP;

export type BuiltinIconName = CoreIconName | ExtendedIconName;
export type IconName = string;

const CORE_ICON_NAMES = Object.keys(CORE_ICON_MAP) as readonly CoreIconName[];

export const ICON_NAMES: readonly BuiltinIconName[] = [
  ...CORE_ICON_NAMES,
  ...EXTENDED_ICON_NAMES,
];

const CORE_ICON_LOOKUP: Readonly<Record<string, IconSvgElement | undefined>> =
  CORE_ICON_MAP;

let extendedIconsLoad: Promise<void> | null = null;

export function preloadExtendedIcons(): Promise<void> {
  if (getExtendedIcons() !== null) return Promise.resolve();
  extendedIconsLoad ??= import("./icon-extended").then(
    () => undefined,
    (error: unknown) => {
      extendedIconsLoad = null;
      throw error;
    },
  );
  return extendedIconsLoad;
}

const EMPTY_ICON: IconSvgElement = [];
const DEFAULT_FALLBACK: BuiltinIconName = "Zap";
const ICON_NAME_SET: ReadonlySet<string> = new Set(ICON_NAMES);
const IconAncestors = createContext<readonly string[]>([]);

export interface IconProps {
  name: IconName;
  fallback?: string;
  className?: string;
  style?: CSSProperties;
  "aria-hidden"?: boolean | "true" | "false";
  "aria-label"?: string;
}

export function isBuiltinIconName(name: string): name is BuiltinIconName {
  return ICON_NAME_SET.has(name);
}

function toBuiltinName(name: string): BuiltinIconName {
  return isBuiltinIconName(name) ? name : DEFAULT_FALLBACK;
}

class IconErrorBoundary extends Component<
  { children: ReactNode; fallback: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

const noopSubscribe = () => () => {};
const getUndefined = () => undefined;

export function Icon({
  name,
  fallback = DEFAULT_FALLBACK,
  ...props
}: IconProps) {
  const ancestors = useContext(IconAncestors);
  const primaryIsBuiltin = isBuiltinIconName(name);
  const primaryCustom = useSyncExternalStore(
    subscribeAppIcons,
    () => getAppIcon(name),
    () => getAppIcon(name),
  );
  const fallbackCustom = useSyncExternalStore(
    primaryIsBuiltin ? noopSubscribe : subscribeAppIcons,
    primaryIsBuiltin ? getUndefined : () => getAppIcon(fallback),
    primaryIsBuiltin ? getUndefined : () => getAppIcon(fallback),
  );

  const primaryExists = primaryCustom !== undefined || primaryIsBuiltin;
  const resolved = primaryExists ? name : fallback;
  const definition = primaryExists ? primaryCustom : fallbackCustom;
  const CustomIcon = definition?.component;

  if (
    definition === undefined ||
    CustomIcon === undefined ||
    ancestors.includes(resolved)
  ) {
    return <BuiltinIcon name={toBuiltinName(resolved)} {...props} />;
  }

  return (
    <IconAncestors value={[...ancestors, resolved]}>
      <IconErrorBoundary
        key={definition.key}
        fallback={<BuiltinIcon name={DEFAULT_FALLBACK} {...props} />}
      >
        <span
          className={cn("inline-flex size-6 shrink-0", props.className)}
          style={props.style}
          aria-hidden={props["aria-hidden"]}
          aria-label={props["aria-label"]}
          role={props["aria-label"] ? "img" : undefined}
          data-icon={resolved}
          data-icon-root=""
        >
          <CustomIcon className="size-full" />
        </span>
      </IconErrorBoundary>
    </IconAncestors>
  );
}

/** Chromium turns an `<svg>` on the GPU only at 100% screen scale. Elsewhere it redraws the window every frame, so a wrapper spins instead. */
function Glyph({
  icon,
  className,
  ...root
}: Omit<IconProps, "name" | "fallback"> & { icon: IconSvgElement }) {
  if (!className?.includes("animate-spin")) {
    return <HugeiconsIcon icon={icon} className={className} {...root} />;
  }
  return (
    <span
      className={cn("block w-fit shrink-0", className)}
      role={root["aria-label"] ? "img" : undefined}
      {...root}
    >
      <HugeiconsIcon icon={icon} className="size-full" />
    </span>
  );
}

function BuiltinIcon(props: IconProps) {
  const coreIcon = CORE_ICON_LOOKUP[props.name];
  if (coreIcon !== undefined) {
    return (
      <Glyph
        icon={coreIcon}
        className={cn(props.className)}
        style={props.style}
        aria-hidden={props["aria-hidden"]}
        aria-label={props["aria-label"]}
        data-icon={props.name}
        data-icon-root=""
      />
    );
  }
  return <ExtendedIcon {...props} />;
}

function ExtendedIcon({ name, className, style, ...aria }: IconProps) {
  const extendedIcons: Readonly<
    Record<string, IconSvgElement | undefined>
  > | null = useSyncExternalStore(
    subscribeExtendedIcons,
    getExtendedIcons,
    getExtendedIcons,
  );
  const glyph = extendedIcons?.[name];

  useEffect(() => {
    if (glyph === undefined) {
      void preloadExtendedIcons().catch(() => undefined);
    }
  });

  return (
    <Glyph
      icon={glyph ?? EMPTY_ICON}
      className={cn(className)}
      style={style}
      aria-hidden={aria["aria-hidden"]}
      aria-label={aria["aria-label"]}
      data-icon={name}
      data-icon-root=""
      data-icon-pending={glyph === undefined ? "" : undefined}
    />
  );
}
