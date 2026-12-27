# Frontend hooks, composer, and UI

Hooks:

- `useSdk()` → the public API client bound to your plugin: the same areas
  the CLI and the backend `room.sdk` expose (`threads`, `threadSections`,
  `projects`, `environments`, `hosts`, `files`, …), running with the
  signed-in user's session. The first choice for reading and mutating app
  state from a frontend, for example `sdk.threads.spawn(request)`. `spawn` and
  `fork` stamp your plugin as the origin, and the plugin-metadata calls
  default `pluginId`. The client is stable, so it is safe in dependency
  lists. Test with `renderSlot({ sdk: { threads: { … } } })` and read
  `inspection.sdkCalls`.
- `useRpc<typeof rpcContract>()` → `{ call(method, input?) }` — exact method,
  input, and result inference from a type-only backend contract import.
- `useRealtime(channel, handler)` — fires for this plugin's
  `room.realtime.publish(channel, …)` signals while mounted.
- `useRealtimeConnectionState()` — returns `"connecting"`, `"connected"`, or
  `"reconnecting"` for the same shared socket used by `useRealtime`. Reconcile
  durable server state on subsequent transitions to `connected` (not the first
  connection) because plugin signals are ephemeral and are not replayed.
- `useSettings()` → `{ values, isLoading }` — effective non-secret values
  (secret settings are excluded; read them server-side only).
- `useRoomContext()` → `{ projectId, threadId }` from the current route.
- `useRoomNavigate()` → `{ toThread(id), toProject(id), toPluginPanel(path,
{ subPath?, replace? }?), toCompose({ initialPrompt?, focusPrompt? }?),
openThreadPanel({ actionId, title?, params? }), openUrl(url),
experimental_openFilePreview(options), experimental_openFileExternally(options) }`.
  `toCompose` opens the root compose screen; pass `initialPrompt` to seed the
  composer draft and `focusPrompt: true` to focus it. The panel
  opener opens one of the current plugin's registered `threadPanelAction` tabs
  in the current thread surface and returns whether the host accepted it; it
  returns false on surfaces without a thread side panel.
  `openUrl` owns HTTP(S) only and returns false for schemes Cloudroom
  leaves to normal anchor behavior. The two file methods accept an
  `ExperimentalFileOpenOptions` live-file target.
  `experimental_openAddProject()` opens the sidebar's New project flow and
  returns false when no machine can add a project.
- `useComposer()` → the composer this surface belongs to, or the current route's
  draft elsewhere. The handle is stable, so keep it in effects and callbacks.
  Its fields re-render your component: `text`, `draft` (text, mentions, and
  attachments), `selection`, `isEmpty`, `attachmentCount`, `isRunning`,
  `isSubmitting`, `isSubmittingBlocked`, `submittingBlockedReason`, `layout`,
  and `scope`, which names the kind of composer and its identifiers.
  - `replace(next)` or `replace((current) => next)` sets text and mentions in
    one change. Omit `attachments` to keep them. To add a file, upload it with
    `useSdk().projects.attachments.upload` and pass what that returns. Mention
    ranges must fit the new text.
  - `insert(parts, { at?, block? })` adds text or mentions at the cursor, or at
    the `"end"`, which also works off screen. A `{ provider, id, label }` part is
    a pill from one of YOUR `room.ui.registerMentionProvider` providers, resolved
    to fresh context at send time.
  - `submit(options)` sends the draft as Enter would, with the user's picker
    values. `sendAt` queues it for later. `experimental_data` hands plugin-owned
    JSON to dispatch hooks on the first attempt; Cloudroom does not persist it.
  - `setSelection(values)` sets the pickers and resolves with what the composer
    accepted. `onSubmitted(listener)` returns its cleanup.
  - `focus()` moves the caret to the end. `setTextEffect({ className })` paints the
    draft and `setInputLock(true)` makes it read-only. Both clear when the slot
    unmounts or its scope changes.
- `experimental_useThreadVoice({ threadId })` → `{ canStart, state, words,
waveform, unsent, sentAt, start, send, cancel }` — record a voice message for
  a thread outside its message box. Draw your own buttons: `start()`, then
  `send()` or `cancel()`. `state` is `"idle" | "starting" | "recording" |
"sending"`. `words` is `{ settled, changing }` while live words are on, else
  null, so don't rely on it. Give `waveform` a parent with a size. When `unsent`
  is `"failed"`, open the thread: it shows the message with Try again.
- `experimental_useCodeTheme()` → `{ mode, name, theme }` — the code theme
  Cloudroom is currently rendering with. `mode` is `"light" | "dark"`, `name` is the
  registered theme name for that mode, and `theme` is the resolved **VS Code
  theme document** behind it: `{ name, type, fg, bg, colors, tokenColors }`,
  the same document Cloudroom's own highlighter paints from. Reach for it ONLY when
  your plugin renders code with an engine of its own (Monaco, CodeMirror) and
  has to build that engine's theme; for ordinary code and diffs use
  `experimental_SourceCode` / `experimental_Diff`, which are already themed.
  `theme` is null only before the first document resolves, and keeps the
  previous document while a palette switch is in flight — compare `theme.name`
  with `name` to tell a settled state from one still resolving — so a consumer
  that repaints on every change never paints an unthemed frame. Do NOT
  approximate the palette by reading Cloudroom's CSS variables: `--canvas` / `--ink`
  carry the app chrome, not the syntax colors, and a custom palette that
  declares its own code theme would not follow.

```tsx
const composer = useComposer();
composer.insert("Please summarize this.", { at: "end", block: true });
```

Composer customizations:

- Register with `app.composer.customize({ id, scopes?, actions?, plusMenu?,
sendMenu?, banners?, richText?, experimental_popups? })`. Omitted `scopes` means all thread, queued-message,
  side-chat, and new-thread composers.
- `actions` and `banners` are plugin React components. `useComposer()` inside
  them is bound to the composer that mounted the component. Actions render
  before native voice/submit and are unavailable in compact layout; banners
  render above the composer.
  A banner's `chrome` is `"card"` by default or `"bare"`.
- `plusMenu` rows are host-rendered so keyboard navigation, focus restoration,
  and mobile layout remain correct. Each `ComposerPlusMenuItem` supplies
  `id`, `label`, optional `icon`, `description`, and `disabled`, plus
  `run({ composer })`. `disabled` accepts a boolean or a function of the composer.
- `sendMenu` rows have the same shape. They sit behind a small arrow beside
  Send, for other things to do with the draft, like saving it for later.
- `experimental_popups` are `{ id, label, component }`. Open one with
  `composer.experimental_openPopup(id)`. It sits where the `@` menu does, or in
  a drawer on phones. Cloudroom closes it on Escape or a click outside and
  returns the focus. Close it yourself with `experimental_closePopup()`.
- `app.composer.experimental_registerCommand({ id, title, defaultShortcut?,
run({ composer }) })` adds a command to the palette and to Settings →
  Keyboard. It runs in the composer that has the caret, or else in the main
  one. Its shortcut does nothing while the user types in another text field.
- `richText.effects` rules return plain-text `{ from, to }` ranges and a class
  name from plugin CSS. Decorations are paint-only and never mutate the draft.
- Use a vendored Cloudroom prompt icon-button recipe for native-matching action chrome
  and provide an accessible label. Each component/callback is isolated so one
  failing customization does not degrade the native composer. Complete
  reference: `examples/plugins/composer-customization`.

UI components use vendored shadcn source that you own. The former general host
component kit is removed. The app module still exports focused Cloudroom capability
components such as `ThreadChat`, `Markdown`, file links, pickers, source and
diff viewers, and the new-thread composer.

- Builtin plugins in this repo import shared UI from `@cloudroom/shared-ui` (the
  single source of truth the app also consumes and the registry generates
  from); external and example plugins still vendor source through the registry.
- `room-cli plugin new` pre-vendors button, card, input, checkbox, dialog (plus
  their support files: `lib/utils`, `lib/portal-scope`, icon,
  responsive-overlay, drawer, hooks) into `components/ui/` etc., and writes a `components.json`
  whose `@cloudroom` registry is Cloudroom's website. Import via the `@/*` alias: `import { Button } from
"@/components/ui/button"` (tsconfig maps it; `room-cli plugin build` reads it).
- Add more with stock shadcn tooling: `npx shadcn add @cloudroom/select
@cloudroom/table`. The registry carries most of the stock set (accordion,
  alert-dialog, calendar, command, form, sheet, table, …), generated from the
  Cloudroom app's own component source. It always serves the newest version.
  Edit the copies freely; they never change out from under you. Re-running
  `shadcn add` is the manual update path.
- The registry has no chart. For the stock one, run `yes n | npx shadcn add chart`.
  The `n` keeps your own `card.tsx`. Set your own colors: Cloudroom has no
  `--chart-*` variables.
- Some items are Cloudroom's own code, not Radix wrappers: `avatar` and
  `collapsible` among them. Their parts share their own context, so import
  every part from your vendored file. A part taken straight from the
  matching `@radix-ui/*` package doesn't connect to them, and throws "must be
  used within …" after you re-vendor.
- `toast`: `import { toast } from "sonner"` — runtime-shimmed to the host's
  Toaster (`toast.success("Saved")` just works; never mount your own
  `<Toaster>`).
- Never bundled (runtime-shimmed, import freely): react, the portaling
  radix families (`@radix-ui/react-dialog`, `-alert-dialog`, `-popover`,
  `-select`, `-dropdown-menu`, `-context-menu`, `-menubar`, `-hover-card`,
  `-tooltip`, `-navigation-menu`), `sonner`, `vaul`, `@pierre/diffs` (+
  `/react`). Your vendored overlays therefore share the host's
  dismissable-layer/focus/scroll-lock world — stacking against host
  overlays behaves correctly. "Import freely" is about the bundle: `tsc`
  still needs each one's declarations in `node_modules`, so every shimmed
  package is a **type-only `devDependencies` entry at the host's version**
  (the scaffold declares all of them; `room-cli plugin types` repins them;
  `room-cli plugin types --check` reports drift). Never list one in
  `dependencies` — the build would not read it, and a git install would
  bundle a second copy of a singleton.
- Also never bundled, for size rather than singleton reasons: `clsx`,
  `tailwind-merge`, and `class-variance-authority`. Your app bundle uses the
  host's installed copies (tailwind-merge ^3, clsx ^2, cva ^0.7), so keep
  your declared ranges inside those majors. `zod` is NOT shimmed (exposing
  its namespace would bloat the host's boot payload) — it bundles from your
  `node_modules` in both `app.tsx` and `server.ts`, so keep it in
  `dependencies`.
- Source and diffs: use the host components
  `experimental_SourceCode` / `experimental_Diff` (see "Host components"),
  NOT a direct
  `@pierre/diffs` import. The shim stays for compatibility, but hand-rolled
  Pierre usage means owning patch normalization and the code theme yourself,
  and it opts you out of any installed renderer replacement.
- Everything else bundles from YOUR `node_modules` (hugeicons, lucide,
  non-portal radix, zod, form/calendar/chart libs): run `npm install`
  after adding components (`room-cli plugin new` runs the first one; `shadcn add`
  installs each item's declared deps). Users of your prebuilt artifact need no
  npm. Managed source installs do.
- The old cloudroom extras (`EmptyState`, `PageBody`, `Spinner`) are
  gone — write your own (each is a few lines; see
  `plugins/github/components/` for reference implementations).

Old names still work but warn once. Use `UrlLink`, `openUrl`, and `Original`
without their `experimental_` prefix.

One deviation from stock shadcn: `Dialog` renders as a bottom drawer on
compact viewports (the host's responsive behavior) — same API.

Crash isolation stays local to the slot. Additive slots can show a crash chip
or nothing. Replacement slots fall back to the native list or renderer.
`messageDirective` falls back to the original source text.

The `run` pattern (threadPanelAction): `run` is the place to resolve
server state before deciding what to open — e.g. call a backend rpc, then
`openPanel({ title: issue.title, params: { issueId: issue.id } })`, or
`toast.error("No linked issue")` and open nothing. The panel component
should treat `params` as untrusted input (it round-trips through
persistence) and re-fetch fresh data by id rather than embedding whole
payloads in params.

Styling: Tailwind classes compile against the host theme's live CSS
variables — use host token classes (`bg-card`, `text-foreground`,
`text-muted-foreground`, `border-border`, `text-destructive`, …). Never
define custom `@theme` colors and never hand-set `oklch(...)`/gray
literals: the build's Tailwind pass emits default-theme utilities only, and
hardcoded colors break custom palettes.
