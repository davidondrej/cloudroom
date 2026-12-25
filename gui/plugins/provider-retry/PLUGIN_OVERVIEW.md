Keep threads moving when a provider is overloaded or your subscription window is used up. This plugin watches for failed turns and schedules a retry at the right time. You do not have to come back and press send.

## What you get

- Automatic retry after a provider overload, with a short delay that doubles on each attempt.
- Automatic retry after a subscription limit, timed to the reset the provider reports.
- Automatic "continue" when the app or its host daemon restarts mid-turn.
- A queued message card on the thread that you can send now or cancel.
- A cap of four retries per turn.

## How it works

The plugin reacts to each failed turn. It only retries app restarts, overload errors and subscription-window rate limits with a known reset time. A limit still blocked more than 2 minutes after its reset is not retried. Credit and spend limits are not retried. Each retry waits a little past the reset and adds a random spread. Many threads on one account then do not wake at the same instant.

## Settings

- `Maximum automatic wait`: skip a retry when the reset is farther away than 6 hours, 24 hours, or no limit.
- `Fallback for loops`: at its agent's plan limit, a loop runs on the first connected, free agent of this list until the limit resets. The list starts as Gemini 4 Neon, Opus 5.5 and GPT-6.3 Astra, all on high. On by default. It is saved on the website, so it covers Local and Cloud loops.

## CLI

- `room-cli provider-retry status [thread-id] [--json]`: show pending retries.
- `room-cli provider-retry retry <thread-id>`: send a pending retry now.
- `room-cli provider-retry cancel <thread-id>`: cancel every pending retry of the thread. If one may still run, it says so and exits 1.
