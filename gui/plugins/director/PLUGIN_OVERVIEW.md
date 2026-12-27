The Director keeps your other agents moving. It is a normal thread that wakes on a timer, reads your stopped threads, and unblocks them when the next move is obvious.

## What you get

- A **Director** row at the top of the sidebar, above Pinned. It opens the Director's thread. Hover it for three dots that open its settings.
- A message the Director sent shows in that thread as one row in its color, with its icon and name. Click the name to open the Director.
- When the Director sent the latest message in a thread, that thread's unread dot is in the Director's color, not gray.
- A thread the Director started shows the Director's icon, in its color, beside the thread's own icon in the sidebar, like the loop mark.
- A quiet **Agent / Logs** switch in the Director's header to view a persistent structured log of every thread the Director checked, unblocked, retried, or left for you—and why (`room-cli director logs`).
- An automatic ping you turn on yourself, every 30 minutes by default. Each ping wakes the Director with stopped threads in your focus so it picks one to act on.
- No model turn when nothing in focus has changed.
- Discovery: under the last message of the thread you have open, a quiet “Director can handle this · Delegate” line shows when one of your lessons clearly covers what the agent asks. Paid plans, a small Cloud Credit charge per check, one switch turns it off ([scope](../../../docs/scopes/director-discovery.md)).
- A learning mode. For its first 30 turns the Director asks before it acts, and it remembers each correction you give it. At 10 and 20 learnings (or whenever you ask in chat) it offers a one-click card to start acting on its own early while keeping your lessons. Lessons are saved with your Cloudroom account, so they follow you to every computer.
- Settings for the interval, auto-compact threshold (default 50%, 30%–95%), both prompts, the harness, model and effort, its focus (pinned threads only, chosen projects), and its icon and color.
- Change its model any time, in the same chat. The old model first sums up a long chat, so the new one starts light. A line in the chat shows who took over, with a link to start fresh instead.
- The same settings from the terminal: `room-cli director`, `room-cli director set <setting> <value>`.

## How it works

At each ping, plain code checks whether any stopped threads in your focus need attention (skipping with zero tokens when nothing changed), then hands the focus list to the Director. The Director itself picks which thread(s) matter most, reads them with `room-cli`, and either sends a short message, retries a failed turn, or leaves them and says why in its own thread. It never answers permission prompts or forms, and it leaves real decisions to you.

Choose **Environment** in Director settings or run `room-cli director set environment auto|local|cloud` on your computer. **Auto** (default) prefers Cloud and falls back to Local. **Local** needs the app open. **Cloud** waits when Cloud is unavailable. The setting applies the next time you open or run the Director. Each environment has its own chat.
