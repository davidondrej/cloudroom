Get a system notification when an agent asks a question, stops on an error, or finishes a turn, or when a Cloud loop run this computer handles reports `needs-you` (once per run). Turn web and desktop delivery on or off in Settings → Notifications.

## Delivery

The desktop app and open browser tabs show notifications over Cloudroom’s live connection. Quitting the app or closing every tab stops delivery. Browsers need HTTPS (or localhost) and notification permission.

**Phone notifications when the app is closed** (phone app only): Web Push through the website. Cloud threads notify from their Core, even with the computer off. Local threads notify through this plugin while the computer is on, with no thread text unless **Show Local thread text on my phone** is on. A phone with the app on screen isn't notified.

Click a notification to open its thread. Events for one thread within 2 seconds become one notification; a question wins over an error, and an error wins over a finished turn. Read, archived, deleted, and hidden threads stay quiet, and so do chats that settle without a new turn. Several tabs or windows show each notification once. In the desktop app on Linux and macOS, reloading or closing a window clears the notifications it showed.

While Streamer mode is on, web and desktop notifications only say what happened, like "A chat finished", without the thread's title or text.

**When you've been away:** on paid plans, if you typed nothing for a whole weekday and the desktop app is open, one notification names the thread that waits for you and your likely next step. Click it to open the thread with the step typed in, then press Enter to send it. At most once a week, in the daytime, never on weekends. Some accounts don't get it yet. **Desktop notifications** turns it off.

## Settings

- `webEnabled` / **Web notifications**: notify browsers with permission. Default: true.
- `desktopEnabled` / **Desktop notifications**: notify the running desktop app. Default: true.
- `phoneText` / **Show Local thread text on my phone**: Local threads' phone notifications show the title and first line. Default: false.

Switches apply to the whole server and save at once. Each device grants permission with **Allow notifications**. **Send test notification** sends to every connected client of that type with permission.

## CLI and SDK

- `room-cli push-notifications status [--json]`: which channels are on.
- `room-cli push-notifications test <web|desktop>`: send a test. Fails if that channel is off.
- `room-cli plugin config push-notifications set <webEnabled|desktopEnabled> <true|false>`: change a channel.

Agents can send a test with `sdk.plugins.callRpc({ pluginId: "push-notifications", method: "notifications.test", input: { channel: "web" }, outputSchema: z.object({ ok: z.literal(true) }) })`.
