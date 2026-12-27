# Frontend registration and major surfaces

## Frontend (`room.app` entry)

`app.tsx` default-exports `definePluginApp` from `@cloudroom-dev/plugin-sdk/app`.
React and the SDK are **never bundled** — `room-cli plugin build` shims them to
the host's shared runtime, so the bundle only works inside Cloudroom.

```tsx
import {
  definePluginApp,
  useRpc,
  useRealtime,
  useRealtimeConnectionState,
  useSettings,
  useRoomContext,
  useRoomNavigate,
  experimental_FileLink as FileLink,
  UrlLink as UrlLink,
  useComposer,
} from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner"; // shimmed to the host toaster
import { Button } from "@/components/ui/button"; // vendored source YOU own
import { Dialog, DialogContent } from "@/components/ui/dialog";

export default definePluginApp((app) => {
  app.contentScripts.register({
    id: "editor-enhancement",
    mount({ pluginId, generation, signal }) {
      const onKeyDown = (event: KeyboardEvent) => {
        // Ordinary trusted, same-origin DOM behavior.
      };
      document.addEventListener("keydown", onKeyDown, { signal });
      return () => document.removeEventListener("keydown", onKeyDown);
    },
  });
  app.slots.homepageSection({
    id: "issues",
    title: "Open issues",
    component: IssuesSection,
  });
  app.slots.settingsSection({
    id: "settings",
    title: "Connection",
    description: "Configure the remote service used by this plugin.",
    component: SettingsSection,
  });
  app.slots.experimental_appOverlay({
    id: "floating-status",
    component: FloatingStatus,
  });
  app.slots.navPanel({
    id: "board",
    title: "Board",
    icon: "Columns",
    path: "board",
    component: Board,
    fixedTabs: [
      {
        panelId: "board",
        id: "navigation",
        title: "Navigation",
        icon: "PanelRight",
        component: BoardNavigation,
        layout: "flush",
      },
    ],
    experimental_sidebarAccessory: OpenIssueCount,
  });
  app.slots.threadPanelAction({
    id: "issue",
    title: "Open issue",
    component: IssuePanel,
    run: async ({ threadId, openPanel }) => {
      openPanel({ title: `Issue for ${threadId}` });
    },
  });
  app.slots.experimental_newThreadPanelAction({
    id: "template",
    title: "Apply template",
    component: TemplatePanel,
    run: ({ projectId, openPanel }) => {
      openPanel({ title: `Template for ${projectId ?? "projectless"}` });
    },
  });
  app.composer.customize({
    id: "prompt-tools",
    actions: [{ id: "improve", component: ImprovePromptAction }],
    plusMenu: [
      {
        id: "append-checklist",
        label: "Append checklist",
        run: ({ composer }) =>
          composer.insert("- Verify behavior\n- Run checks", {
            at: "end",
            block: true,
          }),
      },
    ],
    banners: [{ id: "workflow", component: WorkflowBanner }],
    richText: {
      effects: [
        {
          id: "todo",
          className: "plugin-todo-highlight",
          match: (text) =>
            Array.from(text.matchAll(/\bTODO\b/g), (match) => ({
              from: match.index,
              to: match.index + match[0].length,
            })),
        },
      ],
    },
  });
  app.slots.pendingInteraction({
    id: "credentials",
    component: CredentialForm,
  });
  app.experimental_sidebarFooter.register({
    kind: "action",
    id: "remote",
    label: "Remote access",
    icon: "Smartphone",
    onActivate: ({ openPluginDetails }) => openPluginDetails(),
  });
  app.slots.experimental_sidebarNavigation({
    id: "compact",
    title: "Compact navigation",
    component: CompactSidebarNavigation,
  });
  app.slots.messageDirective({ id: "inline-vis", component: InlineVis });
  app.slots.experimental_threadList({
    id: "inbox",
    title: "Inbox",
    description: "One flat list, newest thread on top.",
    component: InboxList,
  });
});
```

### An item in every project's menu

`app.slots.experimental_projectAction` adds an item to each project's actions
menu in the sidebar. Selecting it opens `component` as a full page for that
project. The page has no sidebar entry. `badge` is optional.

```tsx
app.slots.experimental_projectAction({
  id: "share",
  title: "Share project",
  icon: "UserRoundPlus",
  badge: "NEW",
  component: ({ projectId }) => { ... },
});
```

### An item in every thread's menu

`app.slots.experimental_threadAction` adds an item to the thread's ⋯ menu, its
right-click menu, and the phone drawer. Plugin items have their own section,
sorted by `group`, then `order`. Return `null` from `item` to hide it, or
`choices` for a submenu.

```tsx
app.slots.experimental_threadAction({
  id: "mute",
  title: "Mute",
  icon: "BellOff",
  group: experimental_THREAD_ACTION_GROUPS.state,
  useData: () => useMutedThreads(),
  item: ({ thread, data }) => ({
    label: data.has(thread.id) ? "Unmute" : "Mute",
    icon: "BellOff",
    run: () => toggleMute(thread.id),
  }),
});
```

`useData` is a hook that runs once for the whole app. Load there, so the item
is ready before the menu opens. It gets the `threadIds` with a menu on screen.
`item` must be pure.

A plugin that draws the thread list itself opens Cloudroom's own menu with
`experimental_ThreadActionsMenu` and `experimental_ThreadActionsContextMenu`.

### A control in the thread header

`app.slots.experimental_threadHeaderAction` renders a component in the thread
header's action row. Use it for live plugin state.

```tsx
app.slots.experimental_threadHeaderAction({
  id: "subagents",
  title: "Subagents",
  component: ({ threadId, projectId, isCompactViewport }) => { ... },
});
```

The row is a 48px chrome row with 28px controls. Render one inline control.
Put taller content in a portalled popover. The host limits the layout box, but
it does not clip painted overflow. `title`
names the host's wrapper region — your icon-only button still needs its own
accessible name. A split layout renders one header
per pane, so your component mounts once per visible thread — keep per-thread
state in the component, never in a module-level singleton.

To say who can see the thread, set `placement: "share"`. The component is then
a row in the header's Share menu, mounted while the menu is open.

A common pairing with a replaced sidebar: hide child threads from the list and
surface them here instead, filtering `experimental_useSidebarThreads()` by
`parentThreadId === threadId`.

### A control in the Browser toolbar

`app.slots.experimental_browserToolbarAction` renders a component beside the
address bar of every built-in Browser tab. The component receives the owning
`threadId`, current `tabId`, top-level `url`, and `isCompactViewport` state.
Use these host-provided values to scope actions to the visible tab; do not infer
the active Browser from global state.

```tsx
app.slots.experimental_browserToolbarAction({
  id: "annotate",
  title: "Annotate page",
  component: ({ threadId, tabId, url, isCompactViewport }) => { ... },
});
```

Render a compact toolbar control and move larger UI into a host-owned panel or
portalled popover. `title` names the host wrapper; icon-only controls still need
their own accessible name. A component instance belongs to one Browser tab and
must release tab-scoped resources when it unmounts.

### Replacing the sidebar navigation

`app.slots.experimental_sidebarNavigation` replaces the navigation controls
above the thread list. The component receives `items`, `activeItemId`, and
`isCompactViewport`. The items represent New thread, Search threads, Plugins,
Skills, and plugin panels. Cloudroom keeps the drawer, thread list, footer,
resize handle, and hidden-body shortcut policy.

Each item has an `id`, `label`, semantic `icon`, host `action`, disabled state,
shortcut metadata, and `experimental_splitProps`. Spread the split props onto
the interactive element. Call
`experimental_activate(item.id, { openInSplit })` for activation. Search opens
the host quick palette. The former inline sidebar search field and query state
are not part of this API.

The component also receives `experimental_Original`. Render it to delegate to
Cloudroom without another replacement lookup. Cloudroom restores the original controls if
the selected replacement is unavailable or crashes. Users can select
Automatic, Cloudroom, or one plugin under Settings → Appearance → Navigation.

### Replacing the sidebar thread list

`app.slots.experimental_threadList` is the one **exclusive** slot: only one
list fills the sidebar's scroll area. Registering activates the replacement
while the plugin is enabled. If multiple plugins register one, the first in
deterministic slot order is active by default; removing it reveals the next.
The user can pin Cloudroom's list or a specific provider under
**Settings → Appearance → Sidebar**. The choice is per client.

Your component gets the scrolling list and nothing else. The New-thread button,
the search action, the plugin nav rows, and the footer stay host-rendered —
other plugins live in two of those, so a replaced list must not remove them.
So does the row above the list where plugins like the Director draw
(`data-sidebar-top-slot`): don't render that slot yourself.
Put your own controls at the top of your scroll area instead.

If the chosen plugin is disabled, uninstalled, or its component throws, Cloudroom
renders its own list again (plus a toast on a crash), so the sidebar is never
empty.

The component receives:

```ts
interface PluginThreadListProps {
  activeThreadId: string | null;
  activeProjectId: string | null;
  isCompactViewport: boolean;
  /** Closes the mobile drawer. Always call it after opening a thread. */
  onNavigate: () => void;
  /** Deprecated compatibility value for the removed sidebar search field.
      The host always supplies "". */
  searchQuery: string;
  /** Cloudroom's bound thread list. Render it to delegate conditionally without
      re-entering plugin replacement resolution. */
  Original: ComponentType;
}
```

**Reading and acting on threads.**

```tsx
const { status, threads, projects } = experimental_useSidebarThreads();

// threads: PluginSidebarThread[] — id, projectId, title, titleFallback,
// parentThreadId, sectionId, originKind, originPluginId, providerId,
// hasPendingInteraction, activity, isUnread/isPinned/isArchived,
// environment { id, name, branchName, providerId, workspaceDisplayKind },
// where workspaceDisplayKind is deprecated compatibility data; host { id, name },
// createdAt, updatedAt, lastReadAt, latestAttentionAt, and
// `indicator` (Cloudroom's resolved status kind) + `indicatorLabel` (its a11y string).
// Treat an unknown indicator value as "none" — cloudroom adds kinds over time.

// Pull requests are per row and opt-in — a lookup hits the git host, so it is
// deliberately NOT on the thread payload every sidebar loads:
const { pullRequest } = experimental_useSidebarThreadPullRequest(thread.id);
// → { isLoading, pullRequest: { number, title, url, state, attention } | null }
```

Draw a row's status with `experimental_ThreadStatusGlyph`, open threads with
`useRoomNavigate()`, and write through `useSdk().threads`. For the thread menu,
wrap the row in `experimental_ThreadActionsContextMenu`, or open it from your own
button with `experimental_ThreadActionsMenu`. Both show Cloudroom's own items,
delete confirmation included. `experimental_useThreadActions(thread)` returns the
same actions for a menu you draw yourself.

Unit-test a list with `renderSlot(...)` from `@cloudroom-dev/plugin-sdk/testing/app`:
seed rows with the `sidebarThreads` option and assert against
`inspection.sdkCalls` and `inspection.navigateCalls`.

**Splits.** Rows can drag out to the split area:

```tsx
const { splitProps, isAvailable, layout } =
  experimental_useSidebarThreadSplit(thread.id);

<a {...splitProps} onClick={...}>
  {title}
  {/* layout is data: draw a mini-map, a tint, or nothing */}
</a>;
```

The host owns the gesture rules, including the one that matters if your list
has its own drag-to-reorder: a split drag engages only once the pointer leaves
the sidebar.

**Keyboard support is a DOM contract.** Cloudroom's thread shortcuts find rows by
query selector, not by React state. Put both attributes on each row's anchor or
the surface-specific numbered shortcuts, `thread.next`, and `thread.previous`
silently stop working:

```tsx
<a data-sidebar-thread-shortcut-target="" data-sidebar-thread-id={thread.id}>
```

### The provider directory

`experimental_useProviders()` returns `{ status, providers }` — every
registered agent provider in picker order, as the same `ProviderInfo` the
host's composer reads (`id`, `pluginId`, `displayName`, `family`, `icon`,
`logoUrl`, `available`, `capabilities`, `maintenance`, `extensionKinds`,
`composerActions`, and the declared `strings`, `reasoningLevels`,
`serviceTiers`). It reads the host's own cached roster, so
it costs no extra request. Use it whenever a surface shows a thread's or
automation's provider: never vendor provider names or copy in a plugin.

```tsx
const { providers } = experimental_useProviders();
const name =
  providers.find((provider) => provider.id === thread.providerId)
    ?.displayName ?? thread.providerId;
```

`status` is `"loading"` until the roster arrives and `"error"` when the request
failed; `providers` is empty in both cases, so fall back to the id. The
backend counterpart is `room.sdk.providers.list()`. Keep the hook in the plugin
entry (`app.tsx`) and pass names down as props, so view components stay pure
and testable outside the plugin runtime.
