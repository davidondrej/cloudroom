import {
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  toast as sonnerToast,
  type Action,
  type ExternalToast,
} from "@cloudroom/shared-ui/lib/sonner";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  openNotificationCenter,
  recordNotification,
} from "@/lib/notifications/notification-store";

export type AppToastTone =
  | "message"
  | "success"
  | "warning"
  | "error"
  | "loading";

type AppToastForwardedOptionKey =
  | "className"
  | "classNames"
  | "dismissible"
  | "duration"
  | "id"
  | "invert"
  | "onAutoClose"
  | "onDismiss"
  | "position"
  | "richColors"
  | "style"
  | "unstyled";

export interface AppToastOptions extends Pick<
  ExternalToast,
  AppToastForwardedOptionKey
> {
  action?: Action;
  cancel?: Action;
  /** Additional buttons shown alongside `action` and `cancel` on a wrapped row below the description. */
  extraActions?: readonly Action[];
  /** One row: dot, title, muted description, actions. No close button. */
  compact?: boolean;
  description?: ReactNode;
  /** Runs only when the user clicks X, unlike Sonner's onDismiss, which also fires on programmatic dismissals. */
  onClose?: () => void;
}

interface AppToastContentProps {
  action?: Action;
  cancel?: Action;
  extraActions?: readonly Action[];
  compact?: boolean;
  description?: ReactNode;
  dismissible?: boolean;
  id?: number | string;
  notificationId?: string | null;
  onDismiss?: () => void;
  title: ReactNode;
  tone: AppToastTone;
}

interface AppToastOverflowTextProps {
  className?: string;
  content: ReactNode;
  notificationId: string | null;
  onShowMore: () => void;
  testId: string;
}

interface ShowAppToastParams {
  content?: ReactElement;
  options?: AppToastOptions;
  title: ReactNode;
  tone: AppToastTone;
}

interface AppToastActionButtonProps {
  action: Action;
  compact?: boolean;
  id?: number | string;
  priority: "primary" | "secondary";
}

type AppToastMethod = (
  title: ReactNode,
  options?: AppToastOptions,
) => string | number;

const DEFAULT_TOAST_DURATION = 4000;
const ERROR_TOAST_DURATION = 10000;

export function iconForTone(tone: AppToastTone): IconName {
  switch (tone) {
    case "success":
      return "CircleCheck";
    case "warning":
      return "AlertTriangle";
    case "error":
      return "AlertCircle";
    case "loading":
      return "Loading";
    case "message":
      return "Info";
  }
}

function dismissToast(id: number | string | undefined): void {
  if (id === undefined) {
    return;
  }
  sonnerToast.dismiss(id);
}

function AppToastActionButton({
  action,
  compact = false,
  id,
  priority,
}: AppToastActionButtonProps) {
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    action.onClick(event);
    if (event.defaultPrevented) {
      return;
    }
    dismissToast(id);
  };

  return (
    <Button
      type="button"
      variant={compact || priority === "secondary" ? "ghost" : "secondary"}
      size="sm"
      className={
        compact
          ? "h-7 shrink-0 px-2.5 text-[13px] font-medium text-primary-text hover:text-primary-text"
          : priority === "primary"
            ? "h-7 shrink-0 px-2.5 text-xs font-medium"
            : "h-7 shrink-0 px-2 text-xs font-medium text-muted-foreground hover:text-foreground"
      }
      onClick={handleClick}
    >
      {action.label}
    </Button>
  );
}

function AppToastOverflowText({
  className,
  content,
  notificationId,
  onShowMore,
  testId,
}: AppToastOverflowTextProps) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [truncated, setTruncated] = useState(false);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (body === null) {
      return;
    }
    const measure = () => {
      setTruncated(
        body.scrollHeight - body.clientHeight > 1 ||
          body.scrollWidth - body.clientWidth > 1,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, [content]);

  return (
    <div className="min-w-0 w-full">
      <div
        ref={bodyRef}
        data-testid={testId}
        className={cn(
          "line-clamp-4 whitespace-pre-wrap break-words [overflow-wrap:anywhere]",
          className,
        )}
      >
        {content}
      </div>
      {truncated && notificationId !== null ? (
        <Button
          type="button"
          variant="link"
          size="sm"
          className="h-auto shrink-0 px-0 py-0 text-xs text-muted-foreground underline underline-offset-4"
          onClick={onShowMore}
        >
          Show more
        </Button>
      ) : null}
    </div>
  );
}

export function AppToastContent({
  action,
  cancel,
  extraActions,
  compact = false,
  description,
  dismissible = true,
  id,
  notificationId = null,
  onDismiss,
  title,
  tone,
}: AppToastContentProps) {
  const hasActions =
    action !== undefined ||
    cancel !== undefined ||
    (extraActions?.length ?? 0) > 0;
  const showNotification = () => {
    dismissToast(id);
    openNotificationCenter(notificationId);
  };
  const actions = hasActions ? (
    <>
      {action ? (
        <AppToastActionButton
          action={action}
          compact={compact}
          id={id}
          priority="primary"
        />
      ) : null}
      {extraActions?.map((extraAction, index) => (
        <AppToastActionButton
          key={index}
          action={extraAction}
          compact={compact}
          id={id}
          priority="secondary"
        />
      ))}
      {cancel ? (
        <AppToastActionButton
          action={cancel}
          compact={compact}
          id={id}
          priority="secondary"
        />
      ) : null}
    </>
  ) : null;

  if (compact) {
    return (
      <div className="flex h-10 w-[var(--width,320px)] max-w-[calc(100vw-32px)] shrink-0 items-center gap-2.5 rounded-lg border border-foreground/10 bg-popover pl-3.5 pr-1.5 text-[13px] text-popover-foreground shadow-md max-[600px]:w-[calc(100vw-32px)]">
        <span
          className="size-1.5 shrink-0 rounded-full bg-primary"
          aria-hidden
        />
        <span className="shrink-0 font-medium" data-testid="app-toast-title">
          {title}
        </span>
        <span
          className="min-w-0 flex-1 truncate text-muted-foreground"
          data-testid="app-toast-description"
        >
          {description}
        </span>
        {hasActions ? (
          <>
            <span className="h-4 w-px shrink-0 bg-foreground/15" aria-hidden />
            <div className="flex shrink-0 items-center">{actions}</div>
          </>
        ) : null}
      </div>
    );
  }

  return (
    <div className="w-[var(--width,320px)] max-w-[calc(100vw-32px)] shrink-0 rounded-lg border border-border bg-popover py-2.5 pl-3 pr-2 text-popover-foreground shadow-md max-[600px]:w-[calc(100vw-32px)]">
      <div className="flex min-w-0 items-start gap-2.5">
        <div className="mt-0.5 flex size-4 shrink-0 items-center justify-center text-muted-foreground">
          <Icon
            name={iconForTone(tone)}
            className={cn("size-4", tone === "loading" && "animate-spin")}
            style={{ margin: 0 }}
            aria-hidden
          />
        </div>
        <div className="min-w-0 flex-1">
          <AppToastOverflowText
            className="text-[13px] font-medium leading-5"
            content={title}
            notificationId={notificationId}
            onShowMore={showNotification}
            testId="app-toast-title"
          />
          {description ? (
            <div className="mt-0.5 min-w-0 text-xs leading-4 text-muted-foreground">
              <AppToastOverflowText
                content={description}
                notificationId={notificationId}
                onShowMore={showNotification}
                testId="app-toast-description"
              />
            </div>
          ) : null}
          {hasActions ? (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {actions}
            </div>
          ) : null}
        </div>
        {dismissible ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="-mt-0.5 size-6 shrink-0 text-muted-foreground"
            aria-label="Dismiss notification"
            onClick={() => (onDismiss ? onDismiss() : dismissToast(id))}
          >
            <Icon
              name="X"
              className="size-3.5"
              style={{ margin: 0 }}
              aria-hidden
            />
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export const copiedToast = {
  tone: "success",
  title: "Copied",
  options: { id: "clipboard-copied", duration: 2200 },
  content: (
    <div className="room-copied-pill flex h-[34px] w-[98px] items-center gap-[7px] overflow-hidden rounded-full bg-primary pl-[9px] font-sans text-[13px] font-[640] tracking-[-0.15px] text-primary-foreground shadow-[0_5px_16px_-6px_#000c]">
      <span className="grid size-5 shrink-0 place-items-center rounded-full bg-primary-foreground text-primary">
        <Icon
          name="Check"
          className="size-4 [&_path]:stroke-[2.8]"
          style={{ margin: 0 }}
          aria-hidden
        />
      </span>
      <span data-testid="app-toast-title">Copied</span>
    </div>
  ),
} as const;

function showAppToast({
  content,
  options,
  title,
  tone,
}: ShowAppToastParams): string | number {
  const {
    action,
    cancel,
    extraActions,
    className,
    compact,
    description,
    dismissible = true,
    duration,
    onClose,
    ...sonnerOptions
  } = options ?? {};
  const nextDuration =
    duration ??
    (tone === "loading"
      ? Infinity
      : tone === "error"
        ? ERROR_TOAST_DURATION
        : DEFAULT_TOAST_DURATION);
  const notificationId =
    tone === "loading"
      ? null
      : recordNotification({
          toastId: sonnerOptions.id ?? null,
          tone,
          title,
          description: description ?? null,
          createdAt: Date.now(),
        });

  return sonnerToast.custom(
    (id) => content ?? (
      <AppToastContent
        action={action}
        cancel={cancel}
        extraActions={extraActions}
        compact={compact}
        description={description}
        dismissible={dismissible}
        id={id}
        notificationId={notificationId}
        onDismiss={
          onClose
            ? () => {
                onClose();
                dismissToast(id);
              }
            : undefined
        }
        title={title}
        tone={tone}
      />
    ),
    {
      ...sonnerOptions,
      className: cn("room-app-toast", className),
      dismissible,
      duration: nextDuration,
    },
  );
}

const showMessageToast: AppToastMethod = (title, options) =>
  showAppToast({ options, title, tone: "message" });

const showSuccessToast: AppToastMethod = (title, options) =>
  showAppToast({ options, title, tone: "success" });

const showWarningToast: AppToastMethod = (title, options) =>
  showAppToast({ options, title, tone: "warning" });

const showErrorToast: AppToastMethod = (title, options) =>
  showAppToast({ options, title, tone: "error" });

const showLoadingToast: AppToastMethod = (title, options) =>
  showAppToast({ options, title, tone: "loading" });

export const appToast = {
  copied: () => showAppToast(copiedToast),
  dismiss: sonnerToast.dismiss,
  isOpen: (id: number | string) =>
    sonnerToast.getToasts().some((toast) => toast.id === id),
  error: showErrorToast,
  loading: showLoadingToast,
  message: showMessageToast,
  success: showSuccessToast,
  warning: showWarningToast,
};
