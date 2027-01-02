import { cn } from "@cloudroom/shared-ui/lib/utils";

/** One line that keeps both ends of a long name: "AI Goes Vertical -…First 15 min.mp4". Names end in what tells them apart. */
export function TruncateMiddle({
  children: text,
  className,
  end = 12,
}: {
  children: string;
  className?: string;
  /** How many letters of the end to keep, at least. */
  end?: number;
}) {
  const from = text.length - end;
  if (from < 12) {
    return <span className={cn("min-w-0 truncate", className)}>{text}</span>;
  }
  // The end starts at a word when one begins just before.
  const word = text.slice(from - 8, from).search(/[ _-][^ _-]*$/);
  const cut = word < 0 ? from : from - 7 + word;
  return (
    <span className={cn("flex min-w-0 whitespace-pre", className)}>
      <span
        className="shrink-[100000] overflow-hidden text-ellipsis"
        style={{ minWidth: `min(48%, ${cut * 0.45}em)` }}
      >
        {text.slice(0, cut)}
      </span>
      <span className="flex min-w-0 justify-end overflow-hidden">
        {text.slice(cut)}
      </span>
    </span>
  );
}
