import { Icon } from "@cloudroom/shared-ui/icon";
import { useSearchParams } from "react-router";

const OUTCOMES = {
  ok: { icon: "CircleCheck" as const, cls: "size-4 shrink-0", title: "Authentication completed", body: "You can close this window." },
  err: { icon: "CircleX" as const, cls: "size-4 shrink-0 text-destructive", title: "Authentication failed", body: "Something went wrong. Please close this window and try again." },
};

export function AuthCallbackView() {
  const [params] = useSearchParams();
  const { icon, cls, title, body } = params.get("status") === "error" ? OUTCOMES.err : OUTCOMES.ok;
  return (
    <div className="flex justify-center bg-background px-4 pt-12">
      <div className="w-full max-w-sm rounded-lg border border-border bg-card px-4 py-3">
        <div className="flex items-center gap-2">
          <Icon name={icon} className={cls} />
          <h1 className="text-sm font-semibold">{title}</h1>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">{body}</p>
      </div>
    </div>
  );
}
