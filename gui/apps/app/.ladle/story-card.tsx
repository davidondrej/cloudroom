import {
  createContext,
  useContext,
  type CSSProperties,
  type ReactNode,
} from "react";
import { cn } from "@cloudroom/shared-ui/lib/utils";

type Align = "start" | "end";

const CardCtx = createContext<{ grid: boolean; align: Align }>({
  grid: false,
  align: "start",
});

export function StoryCard({
  children,
  className,
  labelWidth,
  columns,
  valueAlign = "start",
}: {
  children: ReactNode;
  className?: string;
  labelWidth?: string;
  columns?: readonly string[];
  valueAlign?: Align;
}) {
  const hasCols = Boolean(columns && columns.length > 0);
  const style: CSSProperties | undefined = hasCols
    ? ({
        "--story-label-width": labelWidth ?? "210px",
        gridTemplateColumns: `var(--story-label-width) repeat(${columns!.length}, minmax(max-content, 1fr))`,
      } as CSSProperties)
    : labelWidth
      ? ({ "--story-label-width": labelWidth } as CSSProperties)
      : undefined;

  return (
    <CardCtx.Provider value={{ grid: hasCols, align: valueAlign }}>
      {hasCols ? (
        <div
          className={cn(
            "m-6 grid items-center gap-x-4 gap-y-3 rounded-md px-4 py-3",
            valueAlign === "end" ? "justify-items-end" : "justify-items-start",
            className,
          )}
          style={style}
        >
          <span aria-hidden="true" />
          {columns!.map((col, idx) => (
            <span
              key={idx}
              className="text-xs font-medium text-muted-foreground"
            >
              {col}
            </span>
          ))}
          {children}
        </div>
      ) : (
        <div
          className={cn("m-6 flex flex-col rounded-md", className)}
          style={style}
        >
          {children}
        </div>
      )}
    </CardCtx.Provider>
  );
}

export function StoryRow({
  label,
  hint,
  children,
  className,
}: {
  label: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const { grid, align } = useContext(CardCtx);
  const heading = (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-sm text-muted-foreground">{label}</span>
      {hint ? (
        <span className="break-words text-xs text-muted-foreground">
          {hint}
        </span>
      ) : null}
    </div>
  );

  if (grid) {
    return (
      <>
        {heading}
        {children}
      </>
    );
  }

  return (
    <div
      className={cn(
        "grid grid-cols-[var(--story-label-width,210px)_minmax(0,1fr)] items-start gap-x-4 px-4 py-3",
        className,
      )}
    >
      {heading}
      <div
        className={cn(
          "flex min-w-0 flex-wrap items-center gap-3",
          align === "end" && "justify-end",
        )}
      >
        {children}
      </div>
    </div>
  );
}
