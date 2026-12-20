export const defaultThemeCss = `
:root, .light {
  --border-seam: color-mix(in oklab, var(--ink) 18%, var(--canvas));
  --ring: color-mix(in oklab, var(--ink) 55%, var(--canvas));
  --sidebar-ring: var(--ring);
  --timeline-accent: var(--primary);
  --file-accent: var(--timeline-accent);
}
.dark {
  --border-seam: color-mix(in oklab, var(--ink) 28%, var(--canvas));
  --ring: color-mix(in oklab, var(--ink) 55%, var(--canvas));
  --sidebar-ring: var(--ring);
  --timeline-accent: var(--primary);
  --file-accent: var(--timeline-accent);
}
:root:not(.dark), .light {
  --primary: #457500;
  --primary-foreground: #ffffff;
  --primary-text: #3d5600;
  --skill-mention-foreground: var(--primary);
}
`;
