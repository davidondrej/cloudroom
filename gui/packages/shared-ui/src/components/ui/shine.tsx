import type { ReactNode } from "react";

/** While `active`, a bright band sweeps across the text or icon, on the GPU (`.shine` in theme.css). */
export function Shine({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  if (!active) return children;
  return (
    <span className="shine">
      <span>
        <span>
          <span>{children}</span>
        </span>
      </span>
    </span>
  );
}
