// The shared page shell for the sign-in, invite and admin pages: strict headers, a dark theme, no scripts.
import type { ServerResponse } from "node:http";

export const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );

const BASE_CSS = `
body { font: 15px/1.5 system-ui, sans-serif; margin: 0; background: #111; color: #eee; }
h1 { font-size: 20px; margin: 0 0 16px; }
h2 { font-size: 16px; margin: 32px 0 12px; }
input[type=email], input[type=password], input[type=text], input[type=number], select, textarea { box-sizing: border-box; width: 100%; padding: 10px 12px; border: 1px solid #444; border-radius: 8px; background: #1b1b1b; color: inherit; font: inherit; margin-bottom: 8px; }
button { padding: 10px 12px; border: 0; border-radius: 8px; background: #bfff00; color: #111; font: inherit; font-weight: 600; cursor: pointer; }
p.error { color: #ff8a80; }
p.ok { color: #bfff00; }
code { background: #1b1b1b; border: 1px solid #333; border-radius: 6px; padding: 2px 6px; word-break: break-all; }
`;

const NARROW_CSS = `
body { min-height: 100vh; display: grid; place-items: center; }
main { width: 320px; max-width: calc(100vw - 32px); }
button { margin-top: 12px; width: 100%; }
`;

const WIDE_CSS = `
main { max-width: 920px; margin: 0 auto; padding: 24px 16px 64px; }
header.bar { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; justify-content: space-between; margin-bottom: 8px; }
header.bar h1 { margin: 0; }
header.bar form { margin: 0; }
button.secondary { background: transparent; color: #eee; border: 1px solid #555; }
button.danger { background: transparent; color: #ff8a80; border: 1px solid #ff8a80; }
button.small { padding: 6px 10px; font-size: 13px; }
.notice { border: 1px solid #444; border-radius: 8px; padding: 10px 14px; margin: 16px 0; }
.notice.ok { border-color: #bfff00; }
.notice.error { border-color: #ff8a80; }
.notice p { margin: 4px 0; }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid #2a2a2a; vertical-align: top; }
th { font-weight: 600; color: #aaa; font-size: 13px; }
.actions { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.actions form { margin: 0; display: inline-flex; gap: 6px; align-items: center; }
.actions input[type=number] { width: 72px; margin: 0; padding: 6px 8px; }
.actions label { font-size: 13px; color: #aaa; display: inline-flex; gap: 4px; align-items: center; }
.muted { color: #aaa; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px 12px; align-items: end; }
.grid button { margin-bottom: 8px; }
@media (max-width: 640px) {
  table, thead, tbody, tr, th, td { display: block; }
  thead { position: absolute; left: -9999px; }
  tr { border-bottom: 1px solid #333; padding: 10px 0; }
  td { border: 0; padding: 4px 0; }
  td[data-label]::before { content: attr(data-label) ": "; color: #aaa; }
}
`;

export type PageOptions = {
  title?: string;
  /** The CSP form-action sources. */
  formAction?: string;
  layout?: "narrow" | "wide";
  headers?: Record<string, string | string[]>;
};

export function sendPage(
  response: ServerResponse,
  status: number,
  body: string,
  options: PageOptions = {},
): void {
  const layout = options.layout ?? "narrow";
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${options.formAction ?? "'self'"}; frame-ancestors 'none'; base-uri 'none'`,
    ...options.headers,
  });
  response.end(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(options.title ?? "Cloudroom")}</title>
<style>${BASE_CSS}${layout === "wide" ? WIDE_CSS : NARROW_CSS}</style>
</head>
<body><main>${body}</main></body>
</html>
`);
}
