import { Skeleton } from "@cloudroom/shared-ui/skeleton";

const DIFF_BAR_WIDTHS = [
  "w-full",
  "w-[96%]",
  "w-[93%]",
  "w-[90%]",
  "w-[87%]",
  "w-[84%]",
] as const;

const SOURCE_BAR_WIDTHS = [
  "w-3/4",
  "w-full",
  "w-5/6",
  "w-2/3",
  "w-full",
  "w-3/5",
] as const;

export function DiffLoadingSkeleton() {
  return (
    <div className="space-y-1.5 px-3 py-3">
      {DIFF_BAR_WIDTHS.map((widthClass, index) => (
        <Skeleton key={index} className={`h-3 ${widthClass} rounded-sm`} />
      ))}
    </div>
  );
}

export function SourceLoadingSkeleton() {
  return (
    <div className="space-y-2 px-4 pt-4" aria-busy>
      {SOURCE_BAR_WIDTHS.map((widthClass, index) => (
        <Skeleton key={index} className={`h-3 ${widthClass} rounded-sm`} />
      ))}
    </div>
  );
}
