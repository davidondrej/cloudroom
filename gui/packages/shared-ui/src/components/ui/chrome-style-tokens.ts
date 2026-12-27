export const CHROME_SECTION_LABEL_CLASS =
  "text-xs font-normal leading-5 text-subtle-foreground/75";

export const CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS =
  "text-subtle-foreground/75 hover:text-muted-foreground data-[state=open]:text-subtle-foreground/75";

/** A main button without lime (David): white in dark mode, near-black in light mode, where white would vanish. */
export const WHITE_BUTTON_CLASS =
  "border-transparent bg-foreground text-background hover:border-transparent hover:bg-foreground/85 hover:text-background dark:bg-white dark:text-black dark:hover:bg-white/90 dark:hover:text-black";

/** A soft gray block with no line around it. */
export const SOFT_CONTROL_CLASS =
  "rounded-lg border-transparent bg-foreground/10";
