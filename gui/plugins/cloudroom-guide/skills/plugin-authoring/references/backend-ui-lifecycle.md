# Host UI, status, and lifecycle

### room.ui — host-rendered UI (no frontend bundle needed)

```ts
room.ui.registerMentionProvider({
  id: "issue",
  label: "Issues",
  triggers: ["@", "#"], // optional; defaults to ["@"]. Valid: @ # $ ! ~
  search({ trigger, query, projectId, threadId }) {
    // 2s time box, failure = empty list
    return [{ id: "42", title: "ENG-42 Fix flake", subtitle: "Todo" }];
  },
  resolve(itemId) {
    // once per unique item AT SEND TIME
    return {
      context: "# ENG-42…",
      experimental_images: [
        {
          type: "localImage",
          path: "/absolute/path/capture.jpg",
          context: "Selected element",
        },
      ],
    }; // attached as agent-only context; throwing BLOCKS the send
  },
});
```

Mention items render under `label` in the menu for each registered trigger.
`experimental_images` may add bounded agent-only `image` URL or `localImage`
path inputs, each with optional `context`. Treat remote and page-derived image
content as untrusted evidence. Invalid images block the send rather than being
silently dropped.
All handlers run server-side. Frontend thread-header actions use
`app.slots.threadHeader`.
There is deliberately no plugin slash-command surface: the composer's `/`
menu lists skills, so a plugin capability that crafts a prompt for the agent
ships as a `skills/` entry instead.

### room.status

`room.status.needsConfiguration(message)` — mark the plugin
`needs-configuration` (shown in `room-cli plugin list` and the UI) instead of
failing. Cleared on the next load.

### room.onDispose and the reload lifecycle

`room.onDispose(hook)` registers cleanup; hooks run **LIFO**. On
reload the host first runs the factory against a candidate registration set.
If it throws, the complete previous set stays live. Once the candidate
succeeds, the host disposes the old host artifact first. It then interrupts
pending plugin input, aborts services, and waits up to five seconds for each
service. A hung service marks the plugin as degraded until it stops. The host
then runs dispose hooks in LIFO order. One failed hook does not stop later
cleanup. It gives in-flight HTTP, RPC, and event handlers five seconds to
finish. It then closes database handles and invalidates the old `cloudroom` object.
Disable and shutdown use the same sequence without a replacement. A
captured `cloudroom` from a previous load throws `PluginContextStaleError` on use
— never stash the API object in module-level state that outlives a load.
