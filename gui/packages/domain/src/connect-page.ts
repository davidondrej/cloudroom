/**
 * The pages where something connects to Cloudroom: signing in, letting an app in, and how it went.
 * One look for the website (web/app/connect-card.tsx), the app's own local pages and the phone relay
 * (David, 2026-12-28, design 3 of 3). Each page has a picture of what connects, one short text and one action.
 * No imports: the website, the desktop server and a Cloudflare Worker all load this file.
 */

export type ConnectPeer = "terminal" | "laptop" | "phone" | "app" | "openai" | "claude";
/** `idle` waits for the person, `busy` works, `ok` connected, `bad` failed. */
export type ConnectLink = "idle" | "busy" | "ok" | "bad";

export const CONNECT_CSS = `
.connect{--soft:#a1a1a1;--bad:#ff7b72;display:grid;place-items:center;width:100%;max-width:none;min-height:100vh;min-height:100dvh;margin:0;padding:24px 16px;font-size:15px;line-height:1.5}
:where(.connect h1,.connect p){margin:0}
.connect-card{width:100%;max-width:432px;border:1px solid #242424;border-radius:26px;background:#121212;text-align:center}
.connect-body{padding:34px clamp(20px,7vw,32px) 26px}
.connect-art{display:flex;align-items:center;justify-content:center}
.connect-tile{display:grid;place-items:center;width:60px;height:60px;border-radius:17px;background:#1e1e1e;box-shadow:inset 0 0 0 1px #2c2c2c}
.connect-tile svg{width:28px;height:28px}
.connect-link{position:relative;display:grid;place-items:center;width:84px;height:28px}
.connect-link::before{content:"";position:absolute;inset:12px 8px;background:radial-gradient(circle,#4a4a4a 1.7px,transparent 2.2px) 0 50%/8.5px 4px repeat-x}
.connect-link[data-link=busy]::before{background-image:radial-gradient(circle,var(--accent) 1.7px,transparent 2.2px);animation:connect-flow .5s linear infinite}
.connect-link[data-link=ok]::before{inset:13px 0;background:var(--accent)}
.connect-link b{position:relative;display:grid;place-items:center;width:28px;height:28px;border-radius:50%;background:var(--accent);color:#000;box-shadow:0 0 0 5px #121212;animation:connect-pop .32s both}
.connect-link[data-link=bad] b{background:var(--bad)}
.connect-link b svg{width:16px;height:16px}
.connect-link[data-link=ok] path{stroke-dasharray:1;animation:connect-draw .42s .12s cubic-bezier(.5,0,.2,1) both}
.connect h1{margin-top:22px;font-size:23px;font-weight:600;line-height:1.2;letter-spacing:-.5px;overflow-wrap:anywhere;text-wrap:balance}
.connect-text{margin-top:8px;color:var(--soft);overflow-wrap:anywhere;text-wrap:balance}
.connect-actions{display:flex;flex-wrap:wrap-reverse;gap:8px;margin-top:26px}
.connect-actions form{display:contents}
.connect-button{display:inline-flex;flex:1 1 0;align-items:center;justify-content:center;gap:10px;min-width:max-content;height:48px;padding:0 12px;border:0;border-radius:999px;background:var(--accent);color:#000;font-family:inherit;font-size:15px;font-weight:600;text-decoration:none;cursor:pointer;transition:background .2s,color .2s}
.connect-button:hover{background:#d2ff4d}
.connect-button.quiet{background:#232323;color:#fff}
.connect-button.quiet:hover{background:#2e2e2e}
.connect-button:disabled{background:#1c1c1c;color:#707070;cursor:not-allowed}
.connect-button[data-busy]{color:#c9c9c9}
.connect-button[data-busy]::before{content:"";width:14px;height:14px;border:2px solid #3b3b3b;border-top-color:currentColor;border-radius:50%;animation:connect-spin .8s linear infinite}
.connect-button[data-retry]{position:relative;overflow:hidden;isolation:isolate}
.connect-button[data-retry]::after{content:"";position:absolute;inset:0;z-index:-1;background:rgb(0 0 0/15%);transform-origin:left;animation:connect-fill 10s linear both}
.connect :is(a,button):focus-visible{outline:2px solid #8a8a8a;outline-offset:3px}
.connect-art,.connect h1,.connect-text,.connect-body>header~*{animation:connect-in .42s cubic-bezier(.2,.8,.2,1) both}
.connect h1{animation-delay:.03s}
.connect-text{animation-delay:.06s}
.connect-body>header~*{animation-delay:.09s}
@keyframes connect-in{from{opacity:0;transform:translateY(8px)}}
@keyframes connect-pop{from{opacity:0;transform:scale(.6)}60%{transform:scale(1.06)}}
@keyframes connect-draw{from{stroke-dashoffset:1}to{stroke-dashoffset:0}}
@keyframes connect-flow{to{background-position:8.5px 50%}}
@keyframes connect-spin{to{transform:rotate(1turn)}}
@keyframes connect-fill{from{transform:scaleX(0)}}
@media(prefers-reduced-motion:reduce){.connect,.connect *,.connect ::before,.connect ::after{animation:none!important}}
`;

const line = (d: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;
const PEERS: Record<ConnectPeer, string> = {
  terminal: line("M3 4h18v16H3z M7 9l3 3-3 3 M13 15h4"),
  laptop: line("M4 5h16v11H4z M2 19h20"),
  phone: line("M7 2h10v20H7z M11 18h2"),
  app: line("m8 6-6 6 6 6m8-12 6 6-6 6M14 3l-4 18"),
  openai: `<svg viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd"><path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.8956zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"/></svg>`,
  claude: `<svg viewBox="0 0 149 149" fill="currentColor"><path d="M29.05 98.54L58.19 82.19L58.68 80.77L58.19 79.98H56.77L51.9 79.68L35.25 79.23L20.81 78.63L6.82 77.88L3.3 77.13L0 72.78L0.340004 70.61L3.3 68.62L7.54 68.99L16.91 69.63L30.97 70.6L41.17 71.2L56.28 72.77H58.68L59.02 71.8L58.2 71.2L57.56 70.6L43.01 60.74L27.26 50.32L19.01 44.32L14.55 41.28L12.3 38.43L11.33 32.21L15.38 27.75L20.82 28.12L22.21 28.49L27.72 32.73L39.49 41.84L54.86 53.16L57.11 55.03L58.01 54.39L58.12 53.94L57.11 52.25L48.75 37.14L39.83 21.77L35.86 15.4L34.81 11.58C34.44 10.01 34.17 8.69 34.17 7.08L38.78 0.820007L41.33 0L47.48 0.820007L50.07 3.07001L53.89 11.81L60.08 25.57L69.68 44.28L72.49 49.83L73.99 54.97L74.55 56.54H75.52V55.64L76.31 45.1L77.77 32.16L79.19 15.51L79.68 10.82L82 5.2L86.61 2.16L90.21 3.88L93.17 8.12L92.76 10.86L91 22.3L87.55 40.22L85.3 52.22H86.61L88.11 50.72L94.18 42.66L104.38 29.91L108.88 24.85L114.13 19.26L117.5 16.6H123.87L128.56 23.57L126.46 30.77L119.9 39.09L114.46 46.14L106.66 56.64L101.79 65.04L102.24 65.71L103.4 65.6L121.02 61.85L130.54 60.13L141.9 58.18L147.04 60.58L147.6 63.02L145.58 68.01L133.43 71.01L119.18 73.86L97.96 78.88L97.7 79.07L98 79.44L107.56 80.34L111.65 80.56H121.66L140.3 81.95L145.17 85.17L148.09 89.11L147.6 92.11L140.1 95.93L129.98 93.53L106.36 87.91L98.26 85.89H97.14V86.56L103.89 93.16L116.26 104.33L131.75 118.73L132.54 122.29L130.55 125.1L128.45 124.8L114.84 114.56L109.59 109.95L97.7 99.94H96.91V100.99L99.65 105L114.12 126.75L114.87 133.42L113.82 135.59L110.07 136.9L105.95 136.15L97.48 124.26L88.74 110.87L81.69 98.87L80.83 99.36L76.67 144.17L74.72 146.46L70.22 148.18L66.47 145.33L64.48 140.72L66.47 131.61L68.87 119.72L70.82 110.27L72.58 98.53L73.63 94.63L73.56 94.37L72.7 94.48L63.85 106.63L50.39 124.82L39.74 136.22L37.19 137.23L32.77 134.94L33.18 130.85L35.65 127.21L50.39 108.46L59.28 96.84L65.02 90.13L64.98 89.16H64.64L25.49 114.58L18.52 115.48L15.52 112.67L15.89 108.06L17.31 106.56L29.08 98.46L29.04 98.5L29.05 98.54Z"/></svg>`,
};
// branding/app-icon.png at 120px.
const CLOUD = "data:image/png;base64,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";
const mark = (path: string) => `<b><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3">${path}</svg></b>`;
const MARKS: Record<ConnectLink, string> = {
  idle: "",
  busy: "",
  ok: mark(`<path pathLength="1" d="m4.5 12.6 4.9 4.9L19.5 7.4"/>`),
  bad: mark(`<path d="M12 5v9M12 17v2.5"/>`),
};

/** What connects, how it stands, and Cloudroom. Goes inside `.connect-art`. */
export const connectArt = (peer: ConnectPeer, link: ConnectLink): string =>
  `<span class="connect-tile">${PEERS[peer]}</span><span class="connect-link" data-link="${link}">${MARKS[link]}</span><img class="connect-tile" src="${CLOUD}" alt="" width="60" height="60">`;

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** A whole page, for places without React. `title` and `text` are escaped. `actions` and `head` are HTML: never put
 *  outside text in them unescaped. With `nonce`, a strict CSP needs `style-src 'nonce-…'; img-src data:`. */
export function connectPage({ peer, link, title, text, actions, head = "", tab = `${title} | Cloudroom`, nonce }: {
  peer: ConnectPeer; link: ConnectLink; title: string; text?: string; actions?: string; head?: string; tab?: string; nonce?: string;
}): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark">${head}<title>${escape(tab)}</title>
<style${nonce ? ` nonce="${nonce}"` : ""}>:root{--accent:#bfff00;color-scheme:dark}*{box-sizing:border-box}body{margin:0;background:#0a0a0a;color:#fff;font-family:Inter,ui-sans-serif,system-ui,sans-serif;-webkit-font-smoothing:antialiased}${CONNECT_CSS}</style></head>
<body><main class="connect"><section class="connect-card"><div class="connect-body"><div class="connect-art" aria-hidden="true">${connectArt(peer, link)}</div>
<header><h1>${escape(title)}</h1>${text ? `<p class="connect-text" id="text">${escape(text)}</p>` : ""}</header>${actions ? `<div class="connect-actions">${actions}</div>` : ""}</div></section></main></body></html>`;
}

/** Brings the desktop app forward. */
export const OPEN_APP = `<a class="connect-button" href="cloudroom://open">Open Cloudroom</a>`;
