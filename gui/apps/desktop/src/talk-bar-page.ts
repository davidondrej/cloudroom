// The talk bar's page: a small pill with a wave, and the words above it. talk-bar-preload.ts runs it.
/** `isGlass`: the system blurs what is behind, so the page only adds light to it. */
const page = (isGlass: boolean) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Talk to Cloudroom</title>
<style>
  :root {
    color-scheme: ${isGlass ? "light dark" : "dark"};
    interpolate-size: allow-keywords;
    --glide: .2s cubic-bezier(.3, .7, .2, 1);
    /* Room opens faster than a word fades in, so its last letters are never late. */
    --open: .11s cubic-bezier(.3, .7, .2, 1);
    --tint: #a78bfa;
    --text: light-dark(#16161a, #fff);
    --soft: color-mix(in srgb, var(--text) 60%, transparent);
    /* Always strong enough to see on the glass. */
    --ink: light-dark(oklch(from var(--tint) min(l, .55) c h), oklch(from var(--tint) max(l, .78) c h));
    font: 500 13px/20px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif;
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; background: transparent; overflow: hidden; color: var(--text); user-select: none; cursor: default; }
  #stack {
    position: absolute; bottom: 26px; left: 0; right: 0;
    display: flex; flex-direction: column; align-items: center; gap: 8px;
    opacity: 0; transform: translateY(6px) scale(.97); transform-origin: bottom; transition: opacity .18s ease-out, transform var(--glide);
  }
  .shown #stack { opacity: 1; transform: none; }
  .glass {
    position: relative; border-radius: 16px;
    background: ${
      isGlass
        ? "linear-gradient(light-dark(#ffffff59, #ffffff17), light-dark(#ffffff33, #ffffff0a))"
        : "linear-gradient(#ffffff17, #ffffff0a), #17171deb"
    };
    box-shadow: inset 0 0 6px #ffffff14, 0 0 0 .5px light-dark(#0000002e, #00000073), 0 6px 20px light-dark(#0000001f, #00000047);
  }
  /* Light catches the top left and the bottom right of the edge, as on real glass. */
  .glass::before {
    content: ""; position: absolute; inset: 0; border-radius: inherit; padding: 1px; pointer-events: none;
    background: conic-gradient(#ffffff40, #ffffff1f 20%, #ffffff80 36%, #ffffff2e 50%, #ffffff1f 70%, #ffffffa6 88%, #ffffff40);
    -webkit-mask: linear-gradient(#000 0 0) content-box exclude, linear-gradient(#000 0 0);
  }
  #caption { width: 440px; padding: 9px 18px; overflow: clip; transform-origin: bottom; transition: opacity .16s ease-out, transform var(--glide); }
  /* Back into the pill, with its words still in it. Only hiding waits: a hidden box can't take the keyboard. */
  #caption.gone { transition: opacity .16s ease-out, transform var(--glide), visibility .2s; opacity: 0; transform: translateY(10px) scale(.96); visibility: hidden; }
  #words { margin: 0; max-height: 69px; overflow: hidden; font-size: 16px; line-height: 23px; text-align: center; text-wrap: pretty; overflow-wrap: anywhere; }
  #words.long { -webkit-mask: linear-gradient(transparent, #000 23px); }
  #words span { color: var(--soft); }
  textarea {
    display: block; width: 100%; min-height: 23px; max-height: 115px; padding: 0; border: 0; outline: 0; resize: none; background: none;
    color: inherit; font: inherit; font-size: 16px; line-height: 23px; field-sizing: content; user-select: text; cursor: text; scrollbar-width: none;
  }
  textarea::placeholder { color: var(--soft); }
  #note { margin: 4px 0 1px; font-size: 13px; line-height: 18px; color: light-dark(#b3261e, #ffb4a8); }
  #pill { display: flex; align-items: center; height: 34px; max-width: 502px; padding: 0 14px 0 3px; white-space: nowrap; }
  /* Each part closes up by itself, so the pill glides to its new width. */
  #pill > * { flex: none; margin-left: 9px; overflow: hidden; transition: width var(--open), margin var(--open), padding var(--open), opacity .2s ease-in, color .2s, background-color .2s, visibility .2s, height var(--open); }
  #pill > .gone { width: 0; margin-inline: 0; padding-inline: 0; border-width: 0; opacity: 0; visibility: hidden; transition-duration: .2s, .2s, .2s, .1s, .2s, .2s, .2s, .2s; }
  /* Stays a circle on its way out. */
  #pill > #stop.gone { height: 0; }
  /* Only a name that never fits gets dots, not one on its way in. */
  #pill .long { text-overflow: ellipsis; }
  /* Nothing moves before it shows. */
  body:not(.shown) :is(#pill > *, #caption) { transition: none; }
  /* Where a new thread goes, with a thin line before it. */
  #project { display: flex; align-items: center; gap: 6px; padding-left: 10px; border-left: 1px solid color-mix(in srgb, var(--text) 18%, transparent); line-height: 16px; }
  #project svg { flex: none; width: 15px; height: 15px; color: var(--soft); }
  #project span { flex: none; max-width: 140px; overflow: hidden; }
  #icon { display: flex; align-items: center; justify-content: center; width: 17px; height: 17px; font-size: 14px; color: var(--ink); }
  #icon svg { width: 17px; height: 17px; }
  #pill > #label { flex-shrink: 1; }
  canvas { width: 98px; height: 20px; object-fit: cover; color: var(--ink); }
  #stop { display: flex; align-items: center; justify-content: center; width: 22px; height: 22px; margin-right: -8px; padding: 0; border: 0; border-radius: 11px; background: var(--ink); outline: 0; }
  #stop::before { content: ""; width: 8px; height: 8px; border-radius: 2px; background: light-dark(#fff, #16161a); }
  kbd { padding: 0 6px; border-radius: 6px; background: color-mix(in srgb, var(--text) 14%, transparent); color: var(--soft); font: inherit; font-size: 11px; line-height: 18px; }
  /* It opens as a short wave. Then the icon and the button pop out of its ends and push it wider. */
  .enter canvas { animation: wave-in .26s cubic-bezier(.3, .7, .2, 1) backwards; }
  .enter :is(#icon, #stop):not(.gone) { animation: room-in .2s cubic-bezier(.3, .7, .2, 1) .1s backwards, pop-in .32s cubic-bezier(.3, 1.7, .5, 1) .1s backwards; }
  .enter #stop:not(.gone) { animation-delay: .15s; }
  @keyframes wave-in { from { width: 28px; } }
  @keyframes room-in { from { width: 0; height: 0; margin-inline: 0; } }
  @keyframes pop-in { from { opacity: 0; transform: scale(.2); } }
  /* A band of light runs over the words while it works. */
  .busy #label {
    background: linear-gradient(90deg, var(--soft) 40%, var(--text) 50%, var(--soft) 60%) 0 / 250% 100%; -webkit-background-clip: text; color: transparent;
    animation: shine 1.4s linear infinite;
  }
  @keyframes shine { from { background-position: 100% 0; } to { background-position: 0 0; } }
  @media (prefers-reduced-motion: reduce) { .busy #label, .enter * { animation: none !important; } #stack, #stack * { transition: none !important; } }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<div id="stack">
  <div id="caption" class="glass gone">
    <p id="words" aria-live="polite"></p>
    <textarea rows="1" spellcheck="true" aria-label="Message" placeholder="Type a message" hidden></textarea>
    <p id="note" role="status" hidden></p>
  </div>
  <div id="pill" class="glass">
    <span id="icon"></span><canvas></canvas><span id="label" role="status"></span><span id="project" class="gone"><span></span></span><kbd class="gone">↵</kbd>
    <button id="stop" class="gone" type="button" aria-label="Send"></button>
  </div>
</div>
</body>
</html>`;

export const talkBarPageUrl = (isGlass: boolean): string =>
  `data:text/html;charset=utf-8,${encodeURIComponent(page(isGlass))}`;
