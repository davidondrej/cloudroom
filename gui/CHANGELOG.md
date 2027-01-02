# Changelog

Also on [cloudroom.dev/changelog](https://www.cloudroom.dev/changelog).

## 233

Adjust Grok effort in running threads (2027-01-02)

### Changes

- Change Grok Build's effort in a running Cloud thread, and see one usage card when it shares a plan with Cursor.
- On a Mac, hold Right Cmd in any app to talk to your Director or start a thread.
- Sites & files shows your stored files as a gallery with previews, type tabs, and sorting.
- Videos get new controls with one-click jumps and speeds, and several open files get their own row of tabs.
- Cloudroom Agent and Uncensored threads show what the agent is thinking as it works.
- Cloud threads that ran while your laptop slept load their new messages before you open them.
- Hermes installs more reliably and lets you pick a model before you sign in.
- Security fixes.

## 232

Grok 5 in Grok Build (2027-01-01)

### Changes

- Grok Build runs Grok 5 on your computer and in the Cloud, and /grok switches to it.
- The Working animation matches the logo and colors of the agent you use.
- Fresh thread works on Cloud threads too, and brings your subagents and loops along.
- Switch a Cloud thread's agent or model from your phone, even with your computer off.
- An open file in the right panel takes one row at the top instead of two.
- Replies on slow Windows PCs fail less often, and Hermes gets more time to start.
- Shared links work with Vite and Next.js apps, and localhost links in a chat open on your phone.
- Security fixes.

## 231

See your subagents work in chat (2026-12-31)

### Changes

- One line under the last message shows which subagents are still working, and a click opens each one.
- New threads, loops, and model pickers move to the newest version of your model by themselves.
- If a new agent can't answer your first message, Cloudroom Agent on DeepSeek takes over in the same chat.
- App updates download only what changed, and show the percentage, the speed, and what's left.
- Every slide of your 2026 Wrapped has a new look, and you can copy or share each one.
- Turn off a paused loop right from its card, and Resume tells you if it worked.
- Your localhost site shows the agent's changes by itself in the app's browser, and your tabs open again after a restart.
- Security fixes.

## 230

Draw and comment on your site (2026-12-31)

### Changes

- Comment, draw, and tag on your localhost site in the right panel, and your agent knows exactly what you mean.
- Type /experiment to start a Cloud thread that reads your code but can't ship any changes.
- Play videos in slow motion or in reverse, and jump to any moment in Cloud videos.
- On Windows, Computer Use starts on more PCs, and browser setup repairs itself after an interrupted install.
- The app window opens reliably at startup instead of sometimes staying blank.
- Security fixes.

## 229

Loops follow your time zone (2026-12-30)

### Changes

- Set your time zone once in Settings. Your agents know it, and loops on My time move with you when you travel.
- Opus 5.6 and Sonnet 5.6 are in the model picker, and Claude Code keeps itself up to date by default.
- Streamer mode covers pictures and file previews until you click them, and keeps chat text out of notifications.
- Windows installs updates while you're away, restarts for them much faster, and signs in behind a company VPN.
- The app quits faster, and clicks respond right after it opens.
- Copy big files and folders between your computer and your Cloud VM.
- Teleport to Local works with git worktree folders, and the chat tells you why if a move fails.
- Security fixes.

## 228

Two-factor sign-in for your account (2026-12-30)

### Changes

- On Windows, closing the window keeps Cloudroom in the tray, so your agents, loops, and notifications carry on.
- Protect your account with two-factor sign-in, using Google Authenticator or any app like it.
- Arlen 1 joins the Uncensored models.
- The app starts faster when you have thousands of Cloud threads.
- Approve a bigger Cloud sandbox while your agent is busy, and it resizes once the agent is free.
- Teleport and import work with long OpenCode chats, including the agent's replies.
- A new status page at status.cloudroom.run shows if anything is down.
- Security fixes.

## 227

Tag a teammate into your thread (2026-12-29)

### Changes

- Type @ and a teammate's name in your Cloud thread, and they can join and write to your agent.
- Share skills and API keys with your team, and pick who gets each key.
- Terminals keep running when your connection drops, and show the output you missed.
- When your internet goes out, Claude chats say so, and show when you're back online.
- Choose which MCPs each project loads, so agents use less memory.
- Security fixes.

## 226

Saved logins in the agent browser (2026-12-28)

### Changes

- Sign in to a website once in the built-in browser, and agents in that project stay signed in, even after you restart the app.
- Your queued messages go ahead of subagent reports, and agents that finish close together report back in one go.
- The Cloudroom harness offers Claude Opus 5.6 and Kimi K3.2 Flash, with a clear note that their providers store chats.
- On Windows, installing Claude Code shows real progress and picks up where it stopped.
- Security fixes.

## 225

Bigger disks for Cloud sandboxes (2026-12-27)

### Changes

- Give a Cloud thread a disk of up to 128 GB: on paid plans, one click on the low-disk warning adds 32 GB.
- When a slow command maxes out its CPUs, paid plans can double them in one click.
- New versions of the top AI models show up in Cloudroom's model list on their own.
- Subagents in Cloud start with the code your agent is working on, and their edits come back with one command.
- Scrolling through long chats is smoother.
- Security fixes.

## 224

Another AI model reviews your code (2026-12-26)

### Changes

- After longer coding work, one click asks a model from another AI lab to review what your agent changed.
- ChatGPT, Claude, and any other AI agent can start and check your Cloud threads through the new Cloudroom MCP.
- Plugins can add shortcuts, popups, send options, and thread menu items, and draw their own code blocks in replies.
- The File Editor keeps your unsaved text when you switch files, tabs, or threads.
- Security fixes.

## 223

Upload files up to 50 GB (2026-12-26)

### Changes

- Keep files of up to 50 GB each in Cloud Storage, and if your connection drops, only the missing part is sent again.
- On paid plans, save AI models and checkpoints on a private GPU volume, ready for your next GPU session.
- Cloudroom uses less CPU while many agents work, because their animations now run on your graphics chip.
- The 3D Editor keeps your unsaved edits when you switch tabs or threads, and checks every save before it replaces your file.
- Security fixes.

## 222

Lite mode for slower computers (2026-12-25)

### Changes

- Turn on Lite mode in Settings → General → Performance to use much less CPU and memory on older or slower computers.
- Install the 3D Editor plugin to open, edit, and save 3D models beside your chat, or click a part and tell the agent what to change.
- Install the Video review plugin to send notes, screenshots, and marked-up frames from a video straight to your agent.
- Agents on your computer start their subagents in Cloud by default, so your computer stays fast.
- Your first Cloud thread replies sooner, and a command that runs out of memory offers to double it in one click.
- Security fixes.

## 221

Choose where your Director runs (2026-12-25)

### Changes

- Set your Director to Auto, Local, or Cloud in its settings, and the choice syncs across your computers.
- Attach big screenshots without resizing them: images over 10 MB shrink on their own.
- Cloud threads recover from an expired Codex login or a short Antigravity network drop, and keep your waiting messages.
- If your browser can't finish signing you in to the app, a one-time code does it instead.
- Security fixes.

## 220

New threads appear right after Send (2026-12-24)

### Changes

- On desktop, a new thread opens as soon as you press Send, with your message already in it.
- The speed you pick, like Fast, now belongs to the thread, so every later turn uses it.
- Local models can do more: Ollama models without tool support can chat, and long chats on small models get shortened instead of stopping.
- Search runs in the background, so a slow search never holds up the rest of the app.
- Security fixes.

## 219

Secure input for your API keys (2026-12-24)

### Changes

- When an agent needs an API key, a Secure input field opens right in the chat, and the key is never sent to the agent.
- On a Mac, Computer Use reads the words on screen, so agents can work in apps that hide their button names.
- Very long turns and busy subagents keep updating smoothly in the chat.
- The Skills page shows only trusted publishers, and Cloudroom warns you if a known fake skill is installed.
- Two Codex Business seats from the same workspace now work as separate accounts.
- Security fixes.

## 218

Huge chats open in an instant (2026-12-23)

### Changes

- Chats with thousands of background tasks open right away, and auto-saved files no longer show a progress line under your messages.
- Connect Codex to Cloud right in your browser, with no Codex install on your computer.
- Opus 5.6 and Sonnet 5.6 get their full 1M context window in Claude Code, and the model you pick stays picked.
- Agent swarms start their agents first, so the work begins sooner.
- Moving a thread from your Mac to Cloud brings its attachments along, and its old folder stays on your Mac for 2 days.
- Security fixes.

## 217

Turn a finished job into a Loop (2026-12-22)

### Changes

- On paid plans, when a Cloud thread finishes a job worth repeating, one quiet line offers to run it on a schedule, and the thread sets up the Loop for you.
- Connect apps like Linear, Notion, and Supabase in one click in Settings → Connectors, and use them from any agent.
- Turn on Never Stop in Settings → Limits, and a thread that hits its limit carries on with Cloudroom's own agent, then switches back once the limit resets.
- DeepSeek Harness runs in Local and Cloud threads, and Cloud threads on your phone offer every agent and model that runs in Cloud.
- Security fixes.

## 216

Agents switch between your computers (2026-12-21)

### Changes

- Name another computer in chat, like "use my Windows PC", and your Cloud thread switches to it without a click, even waiting for it to wake up.
- Fresh-thread Loops can keep only their latest run pinned, so recurring checks stay tidy in your sidebar.
- On your phone with your computer off, photos you attach show up right away and chat images load once a thread wakes.
- Settings → Cloud environment has a simpler top bar with a direct New environment button, and MCP sign-in follows the environment you pick.
- Security fixes.

## 215

Cloud threads suggest a GPU (2026-12-20)

### Changes

- On paid plans, when a slow job in a Cloud thread would run much faster on a GPU, a small chip offers one, and nothing changes until you approve it.
- When a Cloud disk fills up, move a big finished file to Cloud Storage right from the warning. Files too big to attach can go there too.
- On your phone with your computer off, you can now confirm the 18+ notice and start Uncensored threads.
- Long chats scroll more smoothly when you read back, and the "New" line above new messages is easy to spot.
- Security fixes.

## 214

Plugin search that forgives typos (2026-12-20)

### Changes

- Plugin search understands typos, plurals, and short words, and the Plugins page lists your installed plugins newest first, with Community plugins in their own section.
- New users can start free with Cloudroom's own built-in agent, right from step 2 of onboarding.
- Scrolling up in a long chat stays where you put it, and publishing a site or storing a file from your Mac uploads reliably.
- The Uncensored model list is simpler, and Cloudroom remembers its window size after you close the last window.
- Security fixes.

## 213

Computer Use with several steps at once (2026-12-20)

### Changes

- Computer Use can now click, type, and check in one go, so agents finish work in your apps in far fewer turns.
- When a reply has a localhost link, a Publish button next to it puts the site online, and Free accounts can host private sites too.
- Hard Queue works in Cloud threads: your message waits until the agent and all its subagents finish.
- Click a file the agent read to open it in the side panel, and every popup has one new, simpler look.
- Security fixes.

## 212

Save files straight to cloud storage (2026-12-19)

### Changes

- On paid plans, a file's preview gets a Save button that downloads it or keeps it in your cloud storage.
- Localhost links open in the built-in browser, where paid plans get a Publish button that puts your app online.
- On Windows, if Claude Code is missing, one button in the chat installs it and signs you in.
- A0 Lite, a small terminal agent, runs in Local and Cloud threads, and OpenCode brings your sign-ins and models to Cloud more reliably.
- Security fixes.

## 211

Publish a website from its chat (2026-12-19)

### Changes

- On paid plans, when a chat builds a website, its Share menu gets a Publish button that puts the site online and copies the link.
- Turn on the Sites & files plugin to see everything you host and store on one page, and open, share, or delete it.
- Cloudroom uses much less memory while it starts and when it sits idle.
- /swarm now works anywhere in your message, not only at the start.
- Security fixes.

## 210

One message starts an agent swarm (2026-12-19)

### Changes

- Type /swarm and a task, and your chat leads a team of agents that split the work, check each other, and report back.
- Pick the model Cloudroom's own agent runs on, like GPT-6.3 Astra, Gemini 4 Neon, or Kimi K3.1 Pro, or leave it on Auto.
- New threads can always start on your own computer: set Starting machine to Local in Settings → Agents → Defaults.
- Archiving a Cloud thread right after you fork it no longer leaves the fork stuck.
- Security fixes.

## 209

Cloud threads wait for your computer (2026-12-18)

### Changes

- When a Cloud thread needs your computer while it sleeps, the thread waits at no cost and continues by itself once the computer wakes up.
- Mention plugins in Cloud threads, and mention chips stay in your message after you send it.
- On your phone, Cloud threads are sorted by latest activity, running and pinned threads always show, and more load as you scroll.
- A model you pick for a sleeping loop applies to its next run, and a loop whose model was retired moves to a working one by itself.
- When a Claude model needs extra usage credits, Cloudroom says so plainly and offers another account or agent.
- Security fixes.

## 208

A Director mic on your phone (2026-12-17)

### Changes

- Connecting Claude on a Mac works again.
- New users with only a few threads see their chats from Claude Code, Codex, and other apps faded in the sidebar, and import them all in one click.
- Local models on Pi no longer fail when a reply runs out of room: they keep going by themselves, and one click switches the thread to Uncensored.
- The phone home screen puts the Director first, with a mic that sends your words straight to it.
- Codex models that support it get a Persistent effort for long tasks.
- Streamer mode can turn itself on while you record your screen.
- Long threads open faster and use less memory, and finished Claude Code turns fold away cleanly.
- Security fixes.

## 207

A first agent for everyone (2026-12-17)

### Changes

- Every new install starts with a welcome agent, even without Claude or Codex, and you click one of its ideas to begin.
- Import your chats from Cursor, OpenCode, and Antigravity CLI.
- Sending a voice message works again.
- When you switch the Director to another model, the old one sums up the chat first, so the new one knows where you left off.
- Long threads with many file edits update faster and use less memory.
- Streamer mode covers the names of custom models and keeps them in the picker.
- Local models with a small context window leave room for your prompt.
- Security fixes.

## 206

Streamer mode hides your secrets (2026-12-17)

### Changes

- Streamer mode hides API keys, passwords, emails, IP addresses, and your own list of words while you record or share your screen.
- When a loop hits its plan limit, the next free agent takes over.
- A voice message that fails to send stays in its own chat and retries by itself.
- The Director can run on Uncensored models, and it keeps a more accurate record of its token usage.
- Importing chats is faster and shows live progress for each app.
- Local models pick a context size that fits your computer, and shrink it when memory runs out.
- Cloudroom Agent is now just called Cloudroom, with a new icon.
- Security fixes.

## 205

Sandboxes grow while they run (2026-12-15)

### Changes

- Cloud agents can give their sandbox more CPU and memory in place with room-cli, once you approve.
- When an agent refuses a request, one click continues the thread on Uncensored.
- The Mac picker groups installs by computer and remembers your computer across reinstalls, and mac run works with xonsh, nu, and csh login shells.
- File previews open local HTML files in your browser instead of an error page.
- Security fixes.

## 204

Loops follow the newest models (2026-12-15)

### Changes

- Loops move up to the newest version of their model on their own, or stay on one version with --pin-model.
- Signing in to an agent account again shows each step right under that account, and usage refreshes when you open Accounts or reconnect.
- Scans and loop templates can run on Uncensored DeepSeek 1214 when you have no other agent signed in.
- Cursor starts in new worktrees again, and Antigravity recovers on its own from oversized media files and dropped replies.
- Long replies with thousands of file edits build about 5x faster, so big threads stay responsive.
- Security fixes.

## 203

Director on your phone, computer off (2026-12-14)

### Changes

- Your Cloud Director stays on your phone while your computer is off, so you can open it, chat with it, and change its settings.
- Switch how much context Codex keeps right from the context icon in a thread.
- Sign in to Pi with an account or an API key, and see the next setup step in Settings and the model picker.
- DeepSeek V4.1 Flash 1214 joins the Uncensored models.
- On Windows, room-cli now works in any terminal.
- Files that Codex cites are clickable links, and code blocks in chat look cleaner.
- Long chat histories no longer freeze the app for a moment every hour.
- Security fixes.

## 202

Bigger context windows for Codex (2026-12-13)

### Changes

- Choose how much context Codex keeps, up to 828k tokens on models that support it, in Settings → Agents → Limits.
- Loop templates pick an agent you are signed in to, and a paused loop offers to switch to one that works.
- You can sign in on your phone without a computer connected and use your Cloud threads.
- On your phone, Local threads stay in the sidebar while your Mac is off.
- The phone app gets a simpler message box and full-screen search.
- Hermes runs in Cloud threads without a Local install, and installs on your computer only when you click Install.
- Pi stops when you press Stop during startup, and a retry no longer sends your prompt twice.
- Security fixes.

## 201

Voice Recordings Survive Interruptions (2026-12-12)

### Changes

- You can retry interrupted voice recordings, and long clips get more time to transcribe.
- Grant Mac access to a single Cloud loop thread from chat without changing future runs.
- New skills work in running Local threads without a restart.
- The sidebar uses curved branches to show which subagents belong to each thread.
- Hebrew and Arabic messages now read from right to left.
- Press ⌘E or Ctrl+E while renaming a thread to open the emoji picker without moving the cursor.
- Pi queues messages during compaction and cancels them when you press Stop.
- Security fixes.

## 200

GPT 6.3 Astra in Cloudroom (2026-12-11)

### Changes

- GPT 6.3 Astra works in Cloud threads, and future Codex, Claude Code, and Antigravity models will work there the day they launch.
- A message you send while Claude Code works now interrupts it in under a second, while Loops and other agents still wait their turn.
- Your phone suggests your next prompt even when your Mac is off.
- Claude Team and Enterprise org skills now reach Cloud threads.
- Hitting an Antigravity plan limit shows a card that switches you to another agent in one click.
- Security fixes.

## 199

Full Computer Access on Windows (2026-12-10)

### Changes

- Windows gets the same Computer Access as macOS, with Read and Ask modes and guided setup.
- "Sign in again" on a Claude account shows which email to approve and catches the wrong account right away.
- Hover an Uncensored model to see who made it, its size, and its context window.
- A new top-right card suggests Loops built from your recent prompts.
- Auto-compact is now one simple choice: the agent's default or your own limit.
- Security fixes.

## 198

Cloud threads reconnect right away (2026-12-10)

### Changes

- Skills from your claude.ai synced plugins show in the / menu and run when you pick them.
- Sleeping Cloud threads no longer get stuck on "Reconnecting", and Retry reconnects right away.
- The model picker lists your most-used models first.
- On Linux, one agent running out of memory no longer closes Cloudroom, and quitting on Windows stops local model servers.
- Security fixes.

## 197

Add any GitHub repo by name (2026-12-09)

### Changes

- Star favorite models to list them first, and drag agents in the model picker to reorder them.
- Archived threads still show their agent and repo, faintly, at the bottom left.
- The project picker finds older GitHub repos, and you can add any repo by owner/name.
- Agent installs show a live timer in Settings, and Codex sign-in adds Copy link and Cancel.
- Files over 100 MB are refused right away, and an interrupted upload says so.
- Security fixes.

## 196

Idle Local threads reply again (2026-12-09)

### Changes

- Local threads left idle since v194 open and reply normally again.
- Local models through Pi are more reliable, and Pi sign-in works even when pi is not on your PATH.
- Pi and npm no longer leave stray "exec" icons in the macOS Dock.
- Uncensored sorts models by popularity and size, and shows each model's parameter count.
- Security fixes.

## 195

No more hourly app reloads (2026-12-08)

### Changes

- The app no longer reloads itself every hour, and typing in the message box no longer freezes.
- Huge code blocks render in the background, and long threads and app start-up load faster.
- Codex no longer shows a running background command after a thread finishes, or crash-loops Linux sandboxes.
- Loop starter templates pick a model your account can run, and a failed Local clone leaves no empty folders behind.
- Security fixes.

## 194

Search runs in the background (2026-12-08)

### Changes

- Search and chat history move out of the main app database, so big accounts stay responsive.
- The phone app shows a loading checklist instead of a black screen while it connects.
- The Director has one Off, Learning, and Autonomous switch, new 30-minute and 2-hour wake-ups, and switches models when one fails.
- A dropped connection to your computer no longer freezes the app, starts ghost turns, or sends a queued message twice.
- New Cloud threads no longer show a false "Mac unavailable" error, and stopping a new worktree mid-setup no longer breaks the next send.
- Security fixes.

## 193

Kimi K3.1 Pro joins Uncensored (2026-12-07)

### Changes

- Uncensored adds Kimi K3.1 Pro Abliterated, and new models now appear without an app update.
- Hermes lists each local model once, and its picker drops a Standard/Fast switch that did nothing.
- LM Studio models that keep part of their weights in a second file now load, and adapter files no longer show up as models.
- Local Ollama models get their full context window, and the built-in engine starts on its own and restarts cleanly.
- The thread list no longer freezes on big accounts, and a damaged Cloud sync file no longer crashes the app.
- Security fixes.

## 192

The Director shows you around (2026-12-06)

### Changes

- Turning on the Director starts a short tour, and it can offer to take over the thread you have open.
- Cmd+K highlights the sidebar row of the thread it opens, and search covers Local threads on all your computers.
- Dragging or clicking the chat scrollbar no longer snaps back to the bottom.
- Cloud threads show the reasoning effort picker for every agent again.
- Local models switch to the built-in engine when LM Studio cannot run them, and Gemma 4 is now one click away.
- Chat separators are a calm gray, plugin search puts the best match first, and Antigravity's /swarm shows in the / menu.

## 191

Watch model downloads live (2026-12-06)

### Changes

- Local model downloads show speed and time left, and you can queue several at once.
- Close the model picker mid-download and follow its progress in the top bar.
- Downloaded local models sit first in the model picker, marked green, with clean names.
- If LM Studio cannot run a downloaded model, the app switches to its built-in engine.
- Switching between threads is faster, and Teleport to Local no longer fails with a false disk-space error.

## 190

Lag-free sidebar and chats (2026-12-06)

### Changes

- Fixed the lag that built up over long sessions, and the app quietly refreshes itself while you are away.
- Jumping through and scrolling long pinned lists in the sidebar no longer shows blank rows.
- Uncensored now runs in Cloud threads, with a clearer upgrade screen.
- One-click local models now include 4 uncensored Qwen models, and failed downloads show the error up top.
- Background commands show their name and a pulsing icon in the sidebar.
- Security fixes.

## 189

Pi and Hermes run local models (2026-12-05)

### Changes

- Pi and Hermes can run models on your own computer, with one-click downloads, and Pi now comes built in.
- A new Uncensored agent joins the agent picker.
- New thread opens almost instantly, and switching agents in a Cloud thread no longer times out.
- The Director keeps its Learning or Autonomous mode when you change its model or ping timer.
- Security fixes.

## 188

Clear Cloud chats in place (2026-12-05)

### Changes

- Type /clear in a Cloud thread to start a fresh session in place, with any agent.
- Clicking a Cloud thread starts waking it right away, with live restore progress if it takes a moment.
- Switching agents mid-thread is faster, shows a loader, and no longer makes the sidebar or chat jump.
- Loop templates get colored category chips, and Encryption watch and Post-quantum audit now lead the list.
- Security fixes.

## 187

Sign back in from the chat (2026-12-04)

### Changes

- When a Cloud Claude Code login stops working mid-thread, the chat shows a sign-in button, and the thread continues once you sign in.
- Hermes now offers sign-in or a pasted API key right in the chat, instead of a raw error.
- Antigravity stays on the Google account you pick, Local and Cloud, and you can remove This Mac for Cursor and Antigravity.
- The auto-compact line in the context popover opens its setting in one click.
- Security fixes.

## 186

Smarter Antigravity, sortable agents (2026-12-04)

### Changes

- Antigravity errors now explain themselves: a Google outage card when Google is out of capacity, and a "Google paused this account" card with a link to verify it.
- When Antigravity hits its limit in a Cloud thread, the card now offers Switch account.
- Drag agents by their grip to reorder them on the Accounts page.
- The Director's Role and Ping message fields are compact, and open full-size in one click.
- Security fixes.

## 185

Pinned threads come first (2026-12-03)

### Changes

- With All threads selected, the Director still spends at least half its attention on your pinned threads.
- A Reset chat button in Director settings starts a fresh Director chat in one click. Lessons and settings stay.
- An Archived line at the bottom of the sidebar opens your latest archived threads.
- With the sidebar closed, a Back to app button takes you home from Settings, Plugins, and Skills.
- Restarting the app no longer reruns a Local turn that already finished, and agents' hidden browser tabs no longer take your typing.
- Security fixes.

## 184

Every saved lesson, now editable (2026-12-03)

### Changes

- The Director has a fullscreen manager for what it learned: view, pause, edit, add, or delete each lesson, with undo.
- Director settings are redesigned, with a Learning / Autonomous switch and presets for where it can work.
- Settings → Agents shrinks from 10 tabs to 4, and a new Changelog tab sits under General.
- Claude Code's auto-compact now follows Cloudroom's Auto-compact setting, and the context meter shows the model's real window.
- Loops can skip a run when nothing changed in Git, and can pick their own next run time.
- Security fixes.

## 183

Cloud threads wake up quicker (2026-12-02)

### Changes

- Sleeping Cloud threads start waking when you hover them, and big restores load in parallel with a live progress card.
- A Cloud thread going to sleep no longer shows a false Reconnecting pill.
- The Skills page adds one-click Add for Local and Cloud, category pills, a Top stars sort, and a Starter pack.
- The Director gets an Agent / Logs view with a lasting history of what it did and why.
- Threads a Loop started show an ∞ mark in the sidebar. Turn it off in Appearance.
- Security fixes.

## 182

Long chats open without freezing (2026-12-02)

### Changes

- The first long chat you open after launch no longer freezes the window.
- Loops explain themselves: a queued run says since when it waits, and a run that ended without a report says why.
- A Loop check on an offline or disconnected VPS tells you to turn it back on or reconnect it.
- Cloud Antigravity lists newer models like Gemini 4 Neon, and a message after a rejected model no longer errors.
- On Windows, new Local threads still start when Windows blocks Cloudroom.exe.
- A Claude subagent picks its session back up after a slow Stop, and Teleport warns when Claude Code hook scripts are Git-ignored.
- room-cli thread list and show now show when each thread was last active.
- Security fixes.

## 181

Slash commands open real controls (2026-12-02)

### Changes

- Typing / lists each agent's own commands, and /model, /mcp, /status and /loop open Cloudroom's pickers and cards.
- A new Auto-compact plugin compacts a thread before its context fills up, and the context meter now counts 1M Claude models right.
- The Director now runs in the Cloud and watches both your Local and Cloud threads.
- Hermes in the Cloud lets you pick a model and switch it mid-thread.
- Cloudroom opens when you log in. Turn it off during setup or in Settings.
- Security fixes.

## 180

One Cloud setup per team or repo (2026-12-01)

### Changes

- Set up several named Cloud environments, each with its own GitHub accounts. Cloudroom picks the right one for each repo or organization.
- Codex /plan now uses Codex's own Plan mode, and it stays on until you exit it.
- Typing / in a Cloud thread lists every skill in its sandbox, for every agent.
- Long threads open faster, and unchanged skills are no longer re-read on every prompt.
- Hermes and Antigravity run the model you picked and explain startup errors clearly.
- Security fixes.

## 179

Teleport works inside monorepos (2026-11-30)

### Changes

- Teleport and Fork now put files in the right place when your project is one folder inside a bigger repo.
- Voice input works without a Codex login, and tells you clearly when you reach its weekly limit.
- The context meter shows the right numbers, and compacting a Codex thread no longer crashes.
- Shared thread links update on their own after new replies.
- With your Mac off, the phone app now handles Cloud Loops, attachments, and Secret and GPU approvals.
- Security fixes.

## 178

Codex is back on Linux (2026-11-30)

### Changes

- On Linux, Codex runs again on systems like Fedora Atomic, and Keep Awake never stops the lid or Suspend from sleeping the laptop.
- At a plan limit, Continue with another agent now lets you pick its model too.
- Settings warns when your Cloud GitHub login can't push GitHub Actions workflow changes, and Switch to GitHub App fixes it.
- Up Arrow brings back your past prompts in Cloud threads.
- Security fixes.

## 177

Stalled subagents now speak up (2026-11-30)

### Changes

- A parent agent now hears once when a subagent never starts or goes silent, so it never waits blind.
- A computer you pick with Remember for a Cloud thread stays picked after its sandbox sleeps.
- On Windows, no console window flashes when the app starts, and tools a closed Claude Code left behind no longer block every turn.
- The phone app opens when your Mac is off or its lid just closed, instead of showing an old screen.
- The Director now starts on an agent you are signed in to, with a strong model.
- Pi updates now update the copy Cloudroom actually runs.
- Popovers, tooltips, and the command palette open instantly and never get stuck in the window's corner. Onboarding follows your system's dark mode.
- Security fixes.

## 176

Pick the computer that runs it (2026-11-29)

### Changes

- With two or more computers online, the chat asks which one should run a Cloud agent's command.
- Cloud commits now use your private GitHub email by default, with a Commit email setting for a work address.
- Antigravity threads can compact their chat, and the Cloud context meter now updates live for Antigravity and other ACP agents.
- Five built-in plugins were rebuilt, plugin search is faster, and animations stay smooth when the window is not focused.
- Security fixes.

## 175

Scan first, then steer (2026-11-28)

### Changes

- The Director now starts by scanning your threads, shows its progress as a checklist, and signs each message with its name and icon.
- The Director compacts its own context once it is half full, and you can change that point in its settings.
- Long chats no longer show blank gaps, and a new button jumps back to your last prompt when you scroll up.
- Switching models in Cloud threads is instant and never blocks sending, and computer use asks once per thread and opens new tabs instead of new windows.
- Security fixes.

## 174

The Director learns from any chat (2026-11-28)

### Changes

- The Director now learns from yes, no, and corrections you give in plain chat, and explains how it works the first time you open it.
- Director settings got simpler: a clear on/off switch, pings as often as every minute, up to 5 threads per ping, a warning when its model is too weak, and a window that fits any zoom.
- Each plugin now has one page in Settings, and paused loops get a Fix button that hands the error to an agent.
- Fewer freezes: a server stall every 30 seconds and a burst of Cloud reconnects that locked up the app are fixed, and thread switching is smoother.
- Cloud subagents can message their parent thread on your computer, and the cloud icon is electric lime again.
- Old Claude Code threads keep working: their sessions are now kept for 10 years instead of 30 days.

## 173

Speed, Speed, Speed. (2026-11-27)

### Changes

- Switching threads is near-instant: recent threads stay open, the sidebar no longer redraws on every switch, and shortcuts like Cmd+E load their thread ahead of time.
- The / and @ menus open right away and stay smooth while you type.
- The running spinner turns smoothly, and the Working... icon now mixes each agent's logo with Cloudroom's grid.
- Cloud threads keep showing as running through brief connection drops.
- Claude usage bars survive restarts, and the Director row stays visible while you scroll the sidebar.

## 172

A new home for Scans (2026-11-27)

### Changes

- The Scans tab has two big scan cards. Clicking a running scan opens it instead of starting a second one.
- The Cloudroom Agent icon now shows at the right size on iPhone and in Safari.
- The Loops circle pauses when the window is in the background or scrolled away, so it no longer drains your battery.
- A message that waited 10+ minutes in a busy thread's queue now says when it was sent.
- Claude Desktop chats with messages typed while Claude was busy now import in full, and Hermes Agent installs on Windows.
- Security fixes.

## 171

Meet the Director (2026-11-26)

### Changes

- Meet the Director: a built-in plugin that wakes on a timer, reads your stopped threads, and unblocks the obvious ones. It learns from your first 50 approvals and corrections.
- The Plugins page now shows Cloudroom's own plugins at the top, then every other plugin by popularity.
- Snippets expand instantly as you type, with no flicker, and have a new icon.
- Free plan scans now finish, using far fewer Cloud threads.
- Antigravity threads reconnect on their own after a short internet drop, and the Loops circle now animates when a run finishes.
- Security fixes.

## 170

Computer Use from anywhere (2026-11-26)

### Changes

- Cloud threads can now use your Mac's Computer Use, with the blue highlight and an approval card for each app.
- Local agents that an app restart cut off now pick up where they left off.
- The Get started checklist has clearer steps, including a new "Enable a skill" step.
- Full Access threads that started in Plan mode no longer ask for permission.
- Security fixes.

## 169

Full Access stops interrupting (2026-11-26)

### Changes

- Claude Code in Full Access no longer stops to ask about shell commands it can't fully read.
- A voice message now goes to the thread you recorded it in, even if you switch threads while it transcribes.
- Teleport moves Antigravity and OpenCode 2 chats to the Cloud again, with their history.
- The rename dialog, the sidebar resize handle, and images you send got a cleaner look.
- Security fixes.

## 168

Sign out any connected device (2026-11-25)

### Changes

- Settings → Cloudroom Connect lists every phone and computer connected to your Mac, and you can sign any of them out at once.
- You get an alert when a new device connects, and you can turn Remote access off for this Mac.
- When a Cloud thread can't sign in to Codex or clone a private GitHub repo, you can fix the login right in the chat.
- Antigravity's Cloud sign-in options now sit in its ⋯ menu, and oversized skills no longer stop the others from reaching Cloud threads.
- Security fixes.

## 167

Subagents nest six levels deep (2026-11-25)

### Changes

- Subagents can now nest up to six levels deep, and a parent waiting on them shows a grey cube instead of a spinner.
- A subagent that repeats its last reply no longer wakes its parent or clutters its chat.
- App shortcuts work while the terminal has focus, and Cmd+Shift+C jumps back to the chat.
- Cloud threads and loops follow your project to its new repo, and Claude Code in Cloud reads a CLAUDE.md that arrives after it starts.
- Question cards keep their line breaks, /opus and /neon no longer leave text in the chat box, and Teleport keeps your unsent draft.
- Security fixes.

## 166

Side chats pick their own agent (2026-11-24)

### Changes

- Side chats can use any agent and model: pick one in the side chat, or switch mid-chat.
- In Local threads, when Claude Code or Codex hits its plan limit, the new Cloudroom Agent plugin keeps you going in one click on frontier open source models.
- Loop runs show as a clear divider with the loop name and time, instead of looking like your own message.
- Forking from an agent's reply in Cloud threads works again, and Droid, Agent Zero and OpenClaw now start on their first use in Cloud.
- Security fixes.

## 165

Cloud agents reach Windows PCs (2026-11-24)

### Changes

- Cloud agents can now run commands and move files on your paired Windows computer.
- Windows updates now stage in the background for quick restarts, and npm-installed Claude Code signs in cleanly.
- Back-to-back Claude plan limits in Cloud threads each get a plan-limit card, and restarted Cloud threads no longer report a fake exit status 1.
- Background command markers are now minimal hairline dividers, Claude plan changes sync to Cloud, and Workflow and Cyber scans keep going past unreadable files.
- Security fixes.

## 164

Share only the repos you pick (2026-11-23)

### Changes

- Connect GitHub can now share only the repos you pick with cloud agents.
- Hitting a Claude plan limit in a Cloud thread shows the plan-limit card, not a raw error.
- Cloud previews of dev servers load right away instead of stalling.
- Image attachments show small thumbnails in the message box, and privacy mode hides your email.
- Security fixes.

## 163

Live bubbles for background commands (2026-11-22)

### Changes

- Background commands show as live bubbles in the chat, so you always see why an agent replied on its own.
- Long threads open and update faster, thanks to a rebuilt chat timeline.
- Images in Local chats keep showing, even after the original file is deleted.
- Claude Code sign-in goes straight to login, and Kimi approvals show the real command.
- Pick Electric lime or Crisp white for the Cloud icon in Appearance.
- Security fixes.

## 162

GitLab projects in the cloud (2026-11-21)

### Changes

- Cloud threads now work with GitLab.com projects, not just GitHub.
- Unused worktrees park themselves to free disk, and threads keep running after a worktree move.
- The app starts faster, and sleeping threads open their history at once.
- A subagent bar under the thread title shows every child thread at a glance.
- Signed-out accounts show a one-click Sign in again button right in the chat.
- Security fixes.

## 161

The Antigravity Update (2026-11-21)

### Changes

- Antigravity is a full agent now: one-click Google sign-in, High thinking by default, and it shows even before you install it.
- Antigravity runs in Cloud threads too, and its plan and quota show in the usage box and Settings.
- Fork and Move to worktree work for every agent, not just Claude Code and Codex.
- Long voice recordings are never lost, on your phone or your computer.
- Computer use no longer steals focus from the chat input while you type.
- Archiving a Cloud thread is instant, and Undo works in split panes.
- Cursor's context meter shows real usage, and large local images open in previews.
- Security fixes.

## 160

One-click scans on new threads (2026-11-19)

### Changes

- The new-thread screen offers one-click Workflow and Cyber scans of your work.
- Custom instructions can now apply to just one agent or one model.
- Included context shows as a collapsible chip in sent messages, and survives edits.
- The sidebar shows which thread is using an app on your computer.
- Security fixes.

## 159

A new Ultra Fast speed (2026-11-19)

### Changes

- Codex has a third speed: pick Standard, Fast, or Ultra Fast in the model picker, or type /ultrafast.
- With the sidebar open, the chat is now centered in the free space.
- A short connection drop to a remote computer no longer interrupts threads still running on it.
- A Codex thread stuck on "already has an active writer" recovers on your next message.
- On Windows, Claude skills load without admin rights, and Cursor sign-in works when its CLI is off PATH.
- Security fixes.

## 158

Floating sidebar and snippets (2026-11-18)

### Changes

- The sidebar is now a floating, rounded card with a soft shadow.
- Snippets: save text you reuse, expand it in any message, and keep it synced across your computers.
- Fork a Claude thread from any reply, even after edits or agent switches.
- Switch models with a shortcut in an idle thread and keep the same session.
- Replies show the quoted message as a chip with a hover preview.
- Security fixes.

## 157

Animated grid while agents work (2026-11-17)

### Changes

- A small animated grid now shows next to "Working" and "Thinking", so you can see an agent is busy.
- Sending a voice prompt on your phone leaves the message box empty.
- Deleting a queued message in a Cloud thread is instant, and the deleted message is never sent.
- Cloud Codex threads no longer lose replies that come after a follow-up message.
- Messages to a thread whose agent login failed now wait, and switching its agent sends them again.
- Loop templates have a compact repo picker, one line per repo.
- On Windows, Cloudroom no longer flashes console windows during Git work and chat imports.
- Security fixes.

## 156

Start fresh when context fills up (2026-11-16)

### Changes

- A new context card shows how full a thread is, with Compact and Fresh thread buttons.
- The Git panel runs on a new engine, the same for Local and Cloud threads.
- Loops can take turns between agents, and switch to your other agent when one hits its limit.
- When Cloud is down, a clear "Cloud is paused" banner shows, and Local threads keep working.
- The app works without an account: setup has a "Use without an account" button.
- An agent whose login expired gets a one-click Sign in button in the usage popup.
- Security fixes.

## 155

Copy from any selection (2026-11-16)

### Changes

- Selecting text shows a simpler menu with Reply, Side chat, and Copy, in chats and drafts.
- Copy keeps exactly what you selected, whitespace included.
- Cmd+F opens search, same as Cmd+K.
- Cursor has a Sign in button in the model picker, and Reload really checks again.
- After a Cloud sandbox restarts, your next message no longer gets stuck.
- Restoring a thread right after archiving it now works.
- A new scroll-to-bottom button with a smooth hover.

## 154

Archived threads restore cleanly (2026-11-15)

### Changes

- The Archived threads page shows a Restored toast with an Open button, real totals, and a Retry when loading fails.
- Restoring a thread can bring back its subagent threads too.
- Self-hosters can connect their own Core right from setup, with no Cloudroom account.
- Keep Awake has three levels and is on by default, only while agents work.
- Thread notes now say what each thread is for, then where it stands.
- With two Macs, Cloud threads follow the Mac you are using.
- Selecting text in a draft shows a simple Copy button below it.

## 153

See which chats need you (2026-11-13)

### Changes

- Chats waiting on you stand out in the sidebar: GPU requests in red with an Approve button, everything else in yellow.
- GPU approvals are a card in the chat instead of a full-screen pop-up, and one approval covers the thread for 24 hours.
- New Local worktrees no longer wait on the network, so threads start sooner.
- Settings reopens the last tab you used in each section.
- With two Macs, the app stays on the Mac you picked and shows which one you are viewing.
- Opening a sleeping Cloud thread no longer moves it up the sidebar.
- Security fixes.

## 152

Search deeper from Cmd+K (2026-11-13)

### Changes

- Cmd+K has a new "Not here? Search deeper" link. An agent finds the chat you mean, archived ones too.
- Switching Claude models in a Cloud thread is now instant, and the chat keeps its full context.
- Monthly Wrapped: a shareable Story of your last month in Cloudroom.
- Rename "This Mac" on the Accounts page, and one privacy switch hides emails there and in the usage box.
- New Local worktrees are ready faster.
- Cloud subagents report back to a sleeping parent right away instead of getting lost.
- Security fixes.

## 151

Edit messages with no delay (2026-11-12)

### Changes

- Editing a sent message now applies at once, and Cloud edits are seconds faster.
- Sign in to Codex with one button. Cloudroom installs Codex first if it is missing.
- The Skills page has a new look, with a Featured shelf and a 3-column grid.
- Wallpaper: put your own image or GIF behind New thread and your chats.
- On phones, buttons and suggestions respond to every tap, and new threads open right away.
- Import chats keeps more of your Codex history and groups a repo's worktrees into one project.
- Security fixes.

## 150

Attach files while agents work (2026-11-11)

### Changes

- Files and images you send to a busy Cloud agent now reach it right away, instead of waiting or getting lost.
- After you switch Claude accounts, a thread that hit a limit carries on with the new account.
- The "Limit hit" mark clears as soon as that account works again.
- A message sent while a Cloud sandbox sleeps or wakes shows a calm reconnecting state, not a red error.
- Long voice recordings no longer cut off after 10 seconds.
- Cursor has an Auto-update switch in Settings, off by default.
- Security fixes.

## 149

Rewrite drafts before you send (2026-11-11)

### Changes

- Edit an agent's draft right in the chat, and preview a shorter version with tracked changes before you use it.
- Stop now interrupts Local Claude Code and Codex almost instantly, instead of ending them.
- Settings → Analytics has new tabs for agent hours, models, tokens, and prompts.
- Settings → Instructions is now Prompts, with an editable prompt for chat suggestions.
- The usage panel shows each added Claude account's weekly model limits.
- A turn that never starts now fails and can be retried, instead of staying on "starting".
- Cloud threads write far less to disk while agents type.

## 148

Cloud Credits last 20% longer (2026-11-10)

### Changes

- A CPU-hour on a Cloud sandbox now costs 500 credits instead of 600, with the same plans and prices.
- The project picker for new threads is one clean list: your projects first, repos you can add below.
- Agent questions and Settings → Accounts have a simpler, cleaner look. Press a number key to answer.
- The Cloudroom name shows at the top of the window. Turn it off with "Show Cloudroom name" in Settings.
- Threads start with a shorter system prompt, and custom instructions are sent once per thread.
- Import chats now brings over your Conductor chats.
- Security fixes.

## 147

Every keystroke shows instantly (2026-11-10)

### Changes

- Typed letters appear right away, and the sidebar only redraws the rows that changed.
- Local threads wait out an internet drop and continue on their own once you are back online.
- When Codex signs out in a Cloud thread, a banner with Reconnect fixes it in place.
- Claude Fable 5.2 is in the model pickers for Claude Code, Cursor, and fx.
- The sidebar slides open smoothly, and zooming is faster.
- Side chats show the context window ring.
- A project you collapse in the sidebar stays collapsed.

## 146

One click clears a full Cloud disk (2026-11-08)

### Changes

- When a Cloud disk fills up, one pill with a Clear caches & builds button frees space.
- Hover the effort label to step reasoning effort up or down with small arrows.
- Typing a thread name after @ keeps that thread above files and folders with similar names.
- Forked threads show a thin divider in the chat instead of a banner.
- Settings → Analytics shows when your Cloud Credits were used.
- Cloud threads now accept folder and project tags.
- Security fixes.

## 145

Long messages fold to fit (2026-11-08)

### Changes

- Long messages you send collapse to their start and end, so the chat stays easy to scan.
- Kimi Code now runs in Local and Cloud threads.
- The chat scrollbar grows as your mouse gets close, so it is easier to grab.
- A new Connect agents button replaces the Claude check, and the Claude Code install shows progress with a Cancel button.
- Agents can move their own thread into a fresh worktree with room-cli thread worktree.
- When your app is 3 or more days behind, a small card above the chat offers the update.
- A refused skill message no longer blocks every message after it.

## 144

Switch accounts, every stalled chat resumes (2026-11-07)

### Changes

- When a plan limit stops your agents, switching accounts once continues every stopped thread, Local and Cloud.
- A Mac app opened from the disk image now offers to move itself to Applications in one click, so updates work.
- App shortcuts like Cmd+J and Cmd+T now work while a page in the built-in browser has focus.
- The Windows installer is about 30% smaller and installs faster.
- Background dev servers keep running through account switches, harness switches, and /clear.
- Sign-in now has a Copy link button, for when your default browser is not the one you use.
- Security fixes.

## 143

All your logins on one page (2026-11-06)

### Changes

- Every Claude Code, Codex, and Cursor account now lives on one Accounts page under Settings → Agents.
- Quitting while agents are working asks first, so a stray Cmd+Q never stops them.
- When your other Mac drops, a reconnect dialog replaces the offline banner and brings you back on its own.
- Check for Updates… is now in the app menu.
- Codex follow-ups no longer fail after a turn ends, and a stuck Codex turn can no longer run forever.
- Subagent reports reach their parent even when they arrive mid-turn or during a brief disconnect.
- Security fixes.

## 142

Forks get their own worktree (2026-11-05)

### Changes

- Forking a Local thread gives the fork its own worktree with your code, so two agents never edit the same files.
- Add several Cursor accounts and switch between them, in Local and Cloud.
- One huge tool output no longer kills or freezes a thread.
- When a subagent can't sign in, a Sign in button appears right in the chat.
- Pick a project by typing a path with Tab completion, or find any folder by name.
- Codex errors show their real cause instead of "System error".
- Codex installs on Windows even without npm.

## 141

Runaway threads can't sink your Mac (2026-11-04)

### Changes

- If one thread eats more than half your Mac's memory, Cloudroom stops it before your Mac freezes.
- After a crash or reboot, a thread that was running no longer restarts on its own.
- Moving a big chat to Cloud is much faster, and the progress shows megabytes and time left.
- A Teleport that times out now retries by itself instead of waiting behind Retry.
- Sending the same message twice to an idle thread no longer starts a second turn.
- Paused loops get their own group at the top, with the reason and a Resume button.
- Security fixes.

## 140

Crashed Cloud agents come back (2026-11-03)

### Changes

- A Cloud agent that crashed now restarts as soon as you message it.
- Messages you send to a stopped Cloud thread are saved first, so none get lost while its sandbox wakes.
- Cloud subagents show as starting the moment you spawn them, and can message their parent and siblings.
- An idle cloud browser now pauses until an agent needs it again.
- Setting up a worktree again never wipes your uncommitted work.
- Codex sign-in and status checks never use the copy inside Codex.app.
- Security fixes.

## 139

Archive cleans up after your agents (2026-11-02)

### Changes

- Archiving a Local thread now stops any servers it left running, 10 seconds later, once Undo has passed.
- Archiving a Local thread also frees its idle agent session right away, instead of 30 minutes later.
- Archiving a Cloud subagent that shares its parent's sandbox now stops its agent too.
- When an agent hits its limit, a new Switch account button lets you carry on with another signed-in account.
- Archiving many threads in a row no longer reloads the whole sidebar each time.
- Cloudroom no longer runs the Codex copy inside Codex.app or ChatGPT.app, which could send those apps to the Bin.
- Skills with long paths no longer fail to upload to the cloud on Linux.

## 138

Preview Excel, Word, and PowerPoint (2026-11-02)

### Changes

- The right panel now previews Excel, Word, and PowerPoint files, plus archives and audio.
- "Restart to update" is about 9 seconds faster.
- Archiving a Local thread frees its worktree's disk space right away, and unarchiving brings it back with your work.
- When your disk runs low, Cloudroom clears archived worktrees first.
- Kilo Code and Cline can now be installed as Local agents.
- Unarchive now shows on every archived thread, including forked and child threads.

## 137

Suggested prompts, one Tab away (2026-11-01)

### Changes

- After an agent replies, Cloudroom suggests your next prompt in grey, and Tab fills it in. You can turn it off in Settings.
- Fixed a crash where the app closed seconds after opening on busy computers, mostly on Windows.
- Paused loops now show a small "paused" count next to Loops instead of popups, with Resume on hover.
- Script loops no longer pause during GitHub outages, and a failed Resume can be retried.
- When you use Cloudroom remotely, it now shows pending updates and can restart the host app to install them.
- Pi and OpenCode now start correctly on Windows.
- Finished subagents show their unread dot even if you opened them while they ran.

## 136

Hit a limit, keep the thread (2026-11-01)

### Changes

- When an agent hits its plan limit, one click continues the same thread on another agent.
- Old worktrees are now cleaned up after 3 days, and Settings shows how much disk they use.
- Worktrees untouched for 30 days save any unsaved work to their branch before the folder is removed.
- A subagent's "finished" notice no longer gets stuck in its parent's queue overnight.
- Editing a queued message now fits the editor to your text, with Full Access moved into the toolbar.
- Pi now explains an empty model list and offers a one-click Sign in button.
- Security fixes.

## 135

Cmd+K finds what you mean (2026-10-31)

### Changes

- Cmd+K now ranks your threads and projects by what you mean, not just matching words, with filters for threads, projects, and archived.
- When your Mac is struggling, Cloudroom can suggest moving work to Cloud, and you can hide these hints in Settings → Experiments.
- Ultra effort levels are now hidden from the effort menu, and Settings → Defaults brings them back.
- Cloud previews stay awake while you browse them, and show a clearer error when your app's server isn't running.
- A slash command at the start of a Cloud message now runs even when you attach images.
- Moving a thread between your Mac and Cloud now says clearly when it takes too long.
- Security fixes.

## 134

Your phone no longer needs your Mac (2026-10-31)

### Changes

- You can now start new Cloud threads from your phone while your Mac is off.
- A loop at its Claude or Codex limit now keeps going on the other agent with a same-level model, and you can turn this off in Settings.
- Finished subagents now show their own unread dot in the sidebar.
- Each project now remembers whether its new threads start in Cloud or on this Mac.
- The chat no longer jumps when you open or close the sidebar.
- Switching branches in a Local thread no longer fails when the repo has untracked files.
- Claude Code no longer shows an Update button for a version that can't install yet.

## 133

Choose the keys each loop gets (2026-10-31)

### Changes

- Each Cloud loop now gets only the API keys and .env files you pick for it, from a new Secrets row in the loop dialog.
- A This Mac loop that hits your plan limit now skips that run instead of pausing, and failures show the real error.
- Switching a Cloud thread to a model that can't start keeps your current agent running and shows why.
- Skills and settings now sync on Linux.
- On Windows, loop check scripts, room-cli in PowerShell, and file copies to and from Cloud now work.
- A stray key press can no longer approve a GPU or computer use.
- Security fixes.

## 132

A nudge toward the right project (2026-10-30)

### Changes

- While you type a new thread, Cloudroom suggests the right project if you are in the wrong one, and Enter switches to it.
- You can turn the project hint off, or set how sure it must be, in Settings.
- Droid now runs in Local and Cloud threads, and a signed-in Droid shows up during setup.
- New threads now start where you ran your last one, and fresh installs still start in Cloud.
- Cmd+K now finds threads by part of a word in their name.
- Image attachments look cleaner, and HEIC photos preview again.

## 131

Agents can ask for a GPU (2026-10-29)

### Changes

- Agents can now ask for a cloud GPU for heavy work, and you approve the cost first in a pop-up.
- When a loop pauses, a card shows why, with a Resume button.
- Quitting the Linux app no longer shows a crash dialog.
- Claude Code no longer gets stuck on approvals after Claude cancels a prompt.
- Codex chats saved in compressed form now import.
- Forks and child threads copy their files more reliably.
- A failed attachment now shows as a chip you can dismiss.

## 130

Top up Cloud credits anytime (2026-10-29)

### Changes

- You can now buy extra Cloud credits from the sidebar, the account menu, or the usage limit notice.
- Cloudroom stays responsive with hundreds of threads and pauses animations while its window is in the background.
- Loops have a new details view that works the same for Local and Cloud loops.
- Importing past chats no longer sends one notification per chat.
- Setup now fits small screens, and Windows updates show their progress.

## 129

One open-source home for Cloudroom (2026-10-29)

### Changes

- The app, Core, and skills now live in one open-source repo, and app updates come from it.
- Each agent in Settings has a new menu to make it the default, disconnect it, or remove it.
- Cloudroom uses less CPU while it sits idle.
- Stopping a sleeping Cloud thread no longer wakes it up.
- A new setting collapses subagents in the sidebar.

## 128

Start threads on your other machines (2026-10-28)

### Changes

- The new-thread picker now lists your other machines, so you can start a thread on any of them.
- A project that only lives on another machine now starts there by default.
- Workflow scans stay pinned while they run and show their progress in the sidebar.
- Pop-ups like the GitHub star prompt show at most once a day and remember your answer on every device.
- Mac access finds tools set up in your shell, like Homebrew and nvm.
- Agents can now read iCloud files that aren't downloaded yet.
- Security fixes.

## 127

Cloudroom comes to Windows (2026-10-28)

### Changes

- Cloudroom now runs on Windows 11 x64, in beta.
- Your cloud usage is one number now: Cloud Credits, shown in the sidebar.
- A new Scans tab in Loops finds the loops that would save you the most time.
- Claude Code reconnects MCP servers that failed before each new turn.
- Loops no longer reset a thread's permission mode.
- Messages held by Stop now show as paused.
- Phone access reconnects faster after a dropped connection.

## 126

Cloud threads ready before you click (2026-10-27)

### Changes

- On paid plans, the Cloud threads you can see in the sidebar start waking up before you click them.
- The app stays smooth when many Cloud subagents start at once.
- Attachments can be up to 100 MB, and HEIC photos are turned into JPEGs.
- Terminal output stays readable after the command exits.
- If a Local thread fails to set up, your first prompt is kept for the retry.
- Teleporting several threads at once no longer mixes up their sandboxes.
- Security fixes.

## 125

One-click security scans (2026-10-26)

### Changes

- New users get one-click security scans under the message box. Turn on "Always show one-click prompts" in Appearance to keep them.
- The usage panel shows your Cloudroom plan next to your other providers.
- The Loops page has new cards, a repo menu, and opens instantly.
- Settings has one clean account menu at the bottom, and the Advanced section is gone.
- A quick second message in a new Cloud thread no longer shows up twice.
- Stopping a thread also cancels its pending retries.
- Security fixes.

## 124

A checklist for your first week (2026-10-26)

### Changes

- A short checklist shows 5 steps that get the most out of Cloudroom, like starting a Cloud agent.
- The Loops page has a new header that shows how your loops are running.
- Loops remember their past runs, including what each run did and how sure it was.
- Cloud loops can stop at your plan limit, so they never use extra credits.
- `room-cli loop` sets priority, adds loops from templates, and shows Cloud run history.
- The phone app keeps working with Cloud threads while your Mac is off.
- Security fixes.

## 123

Hand off long Local runs (2026-10-25)

### Changes

- If you haven't used Cloud lately, Cloudroom suggests it for new and long-running Local threads, so you can close your laptop.
- A new setting hides the thread purpose card in the sidebar.
- Cloudroom no longer quits if your Mac sleeps while it starts.
- Claude sign-in works on Fedora.
- Cloud previews and sync no longer stall on an old, retired cloud machine.
- Unarchived subagents stay under their parent thread.
- Security fixes.

## 122

Jump back with Cmd+E (2026-10-25)

### Changes

- Cmd+E opens your last pinned thread, and you can rebind it.
- Cmd+K shows your newest threads first across all projects, and matches titles instantly.
- Computer use asks once per app, not once per thread.
- Importing chats shows live progress, and setup keeps going while it runs.
- Cloud threads finish a project copy that an app restart cut off.
- The context ring shows how many times the context was compacted.
- Security fixes.

## 121

A 110 MB smaller app (2026-10-24)

### Changes

- The app is about 110 MB smaller.
- Include context fills the composer instantly, even in very long threads.
- Big Mac access uploads no longer hold up other jobs.
- Mac-to-Mac opens this Mac if the other one does not load within 20 seconds.
- Cloud threads show the real error when the agent has crashed, instead of "sent".
- The GitHub plugin keeps syncing when gh is slow.
- Security fixes.

## 120

Faster threads and replies (2026-10-24)

### Changes

- Switching threads is much faster, and recent threads open instantly.
- Follow-up messages in Cloud threads get a reply right away.
- Reply opens instantly, even in very long threads.
- A new send button, and it never turns into Stop while you have text typed.
- The slash-command menu opens instantly and ranks model shortcuts with skills.
- Sent images keep their shape while loading, and thread mentions look cleaner.

## 119

Steadier starts after sleep (2026-10-23)

### Changes

- Threads no longer time out on startup when your Mac was asleep.
- Phone and Mac-to-Mac connections drop less often and retry before giving up.
- fx shows its full model list again, and Cloud fx threads can use Max effort.
- The right-click menu no longer closes instantly near the bottom of the sidebar.
- Security fixes.

## 118

One dialog for every loop (2026-10-23)

### Changes

- Add a loop as a Cloud loop that keeps running while your Mac is off, or switch it to Local.
- Local loops now open the same dialog as Cloud loops, with their run logs and scripts.
- "Project default" is now called "Fresh copy of main", so you know where each run starts.
- Edits in an open loop no longer disappear when a new run comes in, and Fast mode now saves.
- Cloud agents now know when a command ran out of memory, instead of guessing why it stopped.

## 117

Loop templates (2026-10-23)

### Changes

- A new Templates tab in Loops: ready-made loops you add to any of your repos in a few clicks.
- Templates are sorted by category and by priority, from P1 Essential to P4 Niche.
- The Loops Overview is now one list, grouped by priority, with turned-off loops at the bottom.
- Click a Cloud loop to see and edit its details. Failed loops show a Failed tag.
- Drag a thread onto another project in the sidebar to move it there.
- Archiving, sending, pinning, and changing effort now feel instant.
- Cloud threads run on the latest Core.

## 116

Move threads between projects (2026-10-22)

### Changes

- Move Local and Cloud threads to another project with `room-cli thread move`.
- Move a Local thread into a Cloudroom-managed worktree with `room-cli thread worktree`.
- Claude's built-in skills like `/code-review` now work in Cloud threads.
- When a Cloud agent stops unexpectedly, the thread now shows why.
- Big file uploads with `room-cli vm push` no longer fail.
- Loop check scripts that print nothing now skip the run instead of failing.
- Cloud threads run on the latest Core.

## 115

Organizations in the app (2026-10-22)

### Changes

- A new Organization page in the app, with Settings and Threads tabs.
- For team members, the Organization plugin turns on by itself.
- Team and repo rules reach every thread in your team's repos, never your personal work.
- Organization settings apply as soon as you save them.
- Signing out of a Mac now also ends its access to your other Macs.
- Security fixes.
- Cloud threads run on the latest Core.

## 114

Security fixes and a leaner app (2026-10-21)

### Changes

- Security fixes.
- The app now runs on Electron 44.9.3.
- Cloud threads run on the latest Core.
- Fewer third-party libraries, replaced with small built-in code.

## 113

Git diff panel for Cloud threads (2026-10-21)

### Changes

- Cloud threads now have a Git info panel and Diff tab, just like Local threads.
- When your Mac is unavailable, Cloud agents now see why.
- Cloud usage shows agent hours everywhere, so the app and pricing page match.
- Running background tasks use a calm static look, so long tasks no longer burn CPU.
- The side chat button sits under the panel toggle, and typing goes straight into the side chat.
- New custom icons for projects, computers, and branches.

## 112

Fork between Local and Cloud (2026-10-21)

### Changes

- Fork any thread to Local or Cloud, and switch its agent or model as you fork.
- Side chats open instantly with one click and start fresh.
- Cloud threads pick up again on their own when a Claude or Codex usage limit resets, or when you switch accounts.
- The Mac helper tells you why Mac access or previews can't connect, like a VPN, proxy, or firewall.
- Previews work behind more firewalls and proxies.
- An open browser no longer keeps a Cloud sandbox awake or uses up your cloud hours.
- New worktrees for big projects start faster.

## 111

Longer Cloud messages, calmer errors (2026-10-20)

### Changes

- Cloud messages can be up to 256 KB, up from 32 KB.
- Cloud errors show the real reason in one calm line, and a full Cloud disk shows one live card instead of many chat rows.
- Cloudroom warns you when Claude or Codex starts paying API prices from usage credits.
- Loops keep the agent and model you pick, and Cloud Loops show it.
- Code blocks keep their copy button in view while you scroll.
- The phone app sees an offline Mac sooner, and Claude chat import no longer skips chats.

## 110

New phone app and top-level threads (2026-10-19)

### Changes

- Set up the phone app at cloudroom.dev/m: scan the QR code in the Phone tab, sign in, and switch between your Macs from your phone.
- Cloud agents can start top-level threads with room-cli thread spawn --top-level.
- Cursor works in Cloud threads again, and OpenClaw runs in Local and Cloud threads.
- When Cloud rejects your saved ChatGPT login, Connect Codex offers Sign in again, and Retry uses the new login.
- A usage card appears in the sidebar once you pass 80% of your plan, with an upgrade button at the limit.
- Light mode gets a clearer green, and images zoom with a pinch and pan with scroll or drag.
- Archiving returns you to the neighboring thread, plugins get a safe mode, plus computer use and Cloud fork fixes.

## 109

Webhook Loops and Cloud without GitHub (2026-10-18)

### Changes

- Loops can start from a webhook, and the New button lets you pick the trigger.
- Cloud threads work for projects not on GitHub, including subagents, forks, and Loops.
- Downloads and builds keep a Cloud sandbox awake for up to 2 hours, so idle sleep no longer kills them.
- Save any Cloud file to your Downloads folder from the side panel.
- room-cli cloud teleport --check tests if a thread can move to Cloud, and the old Local worktree is cleaned up 2 days after the move.
- Extra Claude accounts keep claude.ai connectors in Local threads, and a queued /clear runs only once.
- Archived worktrees are deleted after 21 days by default, plus onboarding and security fixes.

## 108

Cloud subagents with your Mac closed (2026-10-18)

### Changes

- Cloud agents can message, stop, and archive their subagents even while your Mac is closed.
- Subagents tell their parent why they failed, and long replies come back whole.
- Adding a machine over SSH works again.
- Approval cards for Mac commands show the script they run, with Deny as the default.
- File attachments show a colored type icon and their size.
- Theme and starting machine stay in sync across windows, and Settings search opens with /.
- Claude skills accept arguments, pasted secrets lose stray spaces, and Cloud previews get more time to load.

## 107

Loops and multiple Codex accounts (2026-10-17)

### Changes

- Automations are now called Loops, with new Overview and Review tabs.
- Use several Codex accounts across Local and Cloud threads.
- Settings → Machines lists every Mac on your account and lets you switch between them.
- Settings → Accounts shows cleaner account tiles with full usage bars.
- Cloud /compact shows when it finishes and waits for a sleeping agent to wake up.
- Turns started by agents or automations now ask you for approvals instead of silently denying them.
- Double-click to rename on Mac, right-click images to save them, and Linux no longer shows a crash dialog.

## 106

Cloud without GitHub, steadier Mac access (2026-10-16)

### Changes

- Free accounts can start Cloud threads without a GitHub sign-in.
- Cloud automations with a check script can run as often as every minute.
- Copying big files to your Mac works on slow connections, and a busy Mac now says "Mac not responding" instead of "Mac unavailable".
- Cloud agents can read a subagent's full answer with room-cli thread output.
- Forking a Local thread keeps it Local.
- File paths in chat no longer jitter when you hover them.

## 105

Safer archiving and steadier automations (2026-10-15)

### Changes

- Cloud automations keep running after you archive their chat, and recurring ones start a fresh thread for each run.
- Archiving asks first if anything in the thread is still running, and Undo keeps sub-agents under their parent.
- The expand arrow in the sidebar no longer jumps under the Archive button.
- Free accounts see how many cloud agents and hours are left, with a one-click upgrade when they hit a limit.
- Settings marks which agents are Mac only, and setup offers your other signed-in agents.
- Image previews close when you add the image to chat, and thread notes are shorter.

## 104

Steadier Cloud threads and quick forks (2026-10-15)

### Changes

- Run Devin in Cloud threads, using your Mac's Devin login.
- Select text in a chat to reply, fork a new thread with it quoted, or open a side chat.
- Import chats from Pi and Hermes, and open a folder in one click when you have no chats yet.
- Add your Mac's CLIs to a Cloud environment's setup script with one click.
- Smarter thread names, exact model names in pickers, and new sidebar icons.
- Switching a running Claude Code thread to Manual now takes effect on your next message.
- Cloud threads no longer freeze on a stuck message, subagents no longer start twice, and error cards can be closed. Security fixes.

## 103

Cloud queue and clearer threads (2026-10-14)

### Changes

- Free accounts can join the Cloud queue, and the app shows your place in line.
- Free Cloud shows a simple card to sign in with GitHub or upgrade.
- Hover a thread's title to see what it's for and how far along it is.
- Hiding a project keeps its automations running.
- Cloud agents reach your Mac more reliably, with fewer "Mac unavailable" errors.
- The changes badge counts only work that isn't on GitHub yet.
- Live Teleport to Local progress, voice recording fixes, and a crash fix. Security fixes.

## 102

Smoother setup and sign-in (2026-10-13)

### Changes

- Setup now offers your other signed-in agents with one click.
- Cloud Pi threads bring your Mac's custom providers and packages.
- Codex shows a one-click Sign in when your Mac's login expires, and the Usage panel shows your cloud Claude usage.
- Computer use can now pick options in Electron apps.
- A cleaner sidebar, composer, and thread header, a compact archive toast with Undo, and a phone code box that accepts any paste.
- Fixes for Teleport to Cloud and Claude on Linux. Security fixes.

## 101

Phone app with your Mac off (2026-10-13)

### Changes

- Use the phone app even when your Mac is off. It shows the same chat screens as the desktop.
- Cloud subagents now get their own sandbox.
- Settings → Providers shows every agent in one table, with sign-in, Cloud login, and updates.
- Switching agents in a thread works again, and Automations shows Local and Cloud in one list.
- A Report a bug button in the thread header, plus fixes for setup and Teleport to Local. Security fixes.

## 100

Hermes in Cloud, smoother setup (2026-10-12)

### Changes

- Hermes Agent now runs in Cloud threads, and Cursor, opencode, and omp are found right after you install them.
- Importing your old chats no longer slows down your Mac. Agents start only when you send a message.
- Sign in to MCP servers once in Cloud threads, and Codex sign-in shows the real error when it fails.
- New /worktree command, a sidebar grouped by agent, and click any inline code to copy it.
- Fixes for Claude sign-in in Settings, file links in Cloud threads, and cloud automations. Security fixes.

## 99

Cloud automations and a cleaner composer (2026-10-10)

### Changes

- Schedule automations that run in the cloud, from the new Cloud tab or room-cli.
- Switch to another agent in the same thread, and pick model and effort from one split button.
- Permission modes are now Manual, Auto, and Full Access, with a simpler picker.
- Settings has a Plan & billing row, tabs for Cloudroom Connect, and a choice of how long archived worktrees stay.
- A clear notice when a cloud sandbox runs out of disk, and longer messages before "Show more".

## 98

Chat export and Cloud fixes (2026-10-10)

### Changes

- Export your chats from Settings, and auto-delete unused Cloud threads after a set time.
- Cloud Codex threads no longer freeze, and Cloudroom Connect setup works again.
- The model picker closes after you pick a model, and file previews open in Finder.
- Linux: room-cli works without Node, plus share links, keep awake, and Cursor sign-in.
- Security fixes.

## 97

Better search and tables (2026-10-09)

### Changes

- Search matches words in any order and inside words, in threads, pickers, and Settings.
- Wide tables stay inside the chat, with an expand button to see them full size.
- Update Claude Code from Homebrew in one click, and use Cmd+[ and Cmd+] to go back and forward.
- See how much context a Claude thread uses, and Cloud Codex threads now show context usage too.
- Fixes for Claude and Codex sign-in, Cloud follow-ups, app updates, and Linux menus.

## 96

Compact usage and better previews (2026-10-08)

### Changes

- The usage box is now a compact readout that fits inside the sidebar.
- Markdown and CSV files open in a rendered preview by default.
- The Skills page shows every agent's skills, not just Cloudroom's.
- Imported projects keep their GitHub link, so Cloud threads get the full repo.
- Sign in with one browser button, and Linux zoom shortcuts now work.

## 95

Clearer Claude accounts (2026-10-07)

### Changes

- The usage box is wider and shows the account in use for each provider, with a dropdown to switch.
- Accounts settings show each account as a tile, with the one in use highlighted.
- Stop no longer gets stuck on Cloud threads.
- Cursor shows Claude Opus 5.5 in the model picker, and Enter sends right after you attach files.
- Cloudroom starts faster because plugins load in parallel.

## 94

Multiple Claude accounts (2026-10-07)

### Changes

- Add several Claude Code accounts and switch between them in one click. Local and Cloud threads follow the selected account.
- Share read-only links to your threads, with a "Continue in Cloudroom" button.
- On Linux, Cloudroom now shows its proper name and icon.
- "Remove" in the sidebar now hides a project instead of deleting it.
- Fixes for stuck Cloud threads, Cloud Claude sign-in, and expired Codex logins.

## 93

Cloud terminals and side chats (2026-10-06)

### Changes

- Cloud threads get a real terminal. You can also fork them or reply in a side chat.
- A redesigned model picker with provider tabs, a clearer search box, and reasoning on the selected model.
- Share invite links instead of codes, and install more agents in one click from Settings.
- Voice recordings are saved as you speak, so a recording is never lost.
- Cloud threads stay connected more reliably, and a project copy pauses and resumes when its thread sleeps.

## 92

Mac access levels and new Settings (2026-10-05)

### Changes

- Choose how much Cloud agents may do on your Mac: Off, Read-only, Ask first, or Full. A sidebar chip shows and changes it.
- Settings has a new layout with search, plus an Invite friends row.
- /teleport works both ways, and Teleport now supports OpenCode.
- Pick GitHub repos faster with recent-repo chips and search. A new branded loading screen and app icon.
- The app checks the cloud less often, so Cloud stays fast as more people join.

## 91

Faster Cloud and context history (2026-10-04)

### Changes

- Cloud threads wake when you open them and start faster. Add GitHub repos without cloning them to your Mac.
- Click the context ring to pin it and see how much context each turn used.
- The model picker keeps its icons in place and shows a calm note when models are missing.
- The right panel opens on the New Tab page, and Cloud images show a placeholder while they load.
- Cmd+Shift+D renames a thread, and Mac updates ask for your password only once.

## 90

/copy and lighter Cloud checks (2026-10-04)

### Changes

- The app stops checking archived Cloud threads, so Cloud starts face less server load.
- /copy copies the last agent reply to your clipboard. It never goes to the agent.
- New Codex models show up right after you upgrade Codex.
- The invite popup fits small screens, and its Done button works on mobile.

## 89

OpenCode 2 and smoother Cloud (2026-10-04)

### Changes

- OpenCode 2 support, including logins in Cloud sandboxes.
- A new message in a paused Cloud queue goes first and resumes the queue.
- Former VM users move to Cloud sandboxes on sign-in, and sign-out never gets stuck.
- The Mac helper restarts after app updates, so Cloud agents keep Desktop, Documents, and Downloads access.
- A drop zone shows while dragging files. Cmd+B toggles the sidebar and Cmd+G pins a thread.

## 88

Import chats and Local/Cloud tags (2026-10-03)

### Changes

- Import your Claude Code and Codex chats into Local threads.
- Tagged agents show the same Local or Cloud icon as the sidebar. The @ menu adds status and last activity.
- Cloud agents keep going when their project files arrive late.
- Being offline shows a small pill instead of a scary error card.
- Pi 1.0 support, and Cmd+L jumps the sidebar to the open thread.

## 87

Cloud subagents and Goals (2026-10-02)

### Changes

- Cloud agents can start subagents in their own sandbox. They show nested under the parent thread.
- /goal works in Cloud threads, with Pause and Resume for paused or blocked Goals.
- Changing reasoning effort in Cloud threads is instant and stays in sync with what ran.
- Cloudroom finds Codex and Claude Code in more install folders, including the ChatGPT app.
- Cloud threads no longer look stuck when their sandbox falls asleep mid-turn.

## 86

Lime skills and a Cloud branch picker (2026-10-02)

### Changes

- Tagged skills now show as lime /name text, so they stand apart from agent and file mentions.
- The slash menu ranks the commands and skills you use most first.
- Cloud threads can start from any GitHub branch with the new branch picker.
- Images from Cloud threads now show in chat.
- Claude Connect installs Claude Code if it is missing.

## 85

Rounded or sharp corners (2026-10-01)

### Changes

- Rounded corners are back by default. Settings > Appearance > Corners switches to the sharp look.
- New Defaults settings: choose where new threads start, Cloud or your last machine.
- Signing out of the app now signs out that device on cloudroom.dev too.
- The sidebar can be narrower, down to 200px.

## 84

Smoother Claude and Codex sign-in (2026-10-01)

### Changes

- Claude Connect accepts the new sk-ant-usr API keys from the Anthropic Console.
- Codex Connect signs in on this Mac and opens the browser instead of showing an error.
- Onboarding shows the real Claude and Codex logos, with matching Connect buttons.

## 83

Cloud access and friend invites (2026-10-01)

### Changes

- Existing Cloudroom users can claim free Cloud access after signing in.
- Members can invite friends from a new pop-up, with up to 3 invite codes.
- New thread in the sidebar keeps your last-used project.
- Mac updates no longer ask for your password while you are away.
- Sharper design with square corners, and computer use stops when agents are done with it.

## 82

Easier first run (2026-10-01)

### Changes

- New first-run setup picks your first project from recent repos on your Mac. Sign-in returns to the app without a click.
- Connect GitHub for cloud threads in one step.
- Cloud environment shows API keys that exist only on your Mac, with one-click import.
- A full cloud disk no longer freezes a thread, and small projects not on GitHub upload to Cloud in the background.
- The chat input stands out: white on a light-gray page, and a lighter gray in dark mode.

## 81

Faster cloud starts (2026-09-30)

### Changes

- Cloud threads start faster: a sandbox gets ready while you type.
- New cloud threads clone your repo from GitHub and copy only .env files from your Mac.
- Cloud sandboxes run the same Codex and Claude Code versions as your Mac.
- Cloudroom skills come built in, and claude.ai connectors are off by default.
- Cursor is no longer available for new Cloud threads.

## 80

Faster project copies (2026-09-30)

### Changes

- Copying a project from your Mac to Cloud sends half the data, so it is up to 2x faster.
- Project copies survive network drops and show the time left.
- Updates install while the app is idle, and the app always reopens after one.
- Remote windows reload when the server updates, and show the server's version.

## 79

Agent bug reports (2026-09-30)

### Changes

- New: when an agent hits a Cloudroom bug, it can report it to us by itself. Turn this off in Settings.
- Threads cut off by an app restart continue on their own.
- Cloud project copies retry a failed GitHub clone and show the real Git error.
- Cloud threads reach your Mac again when another Mac helper is paired with the VM.
- Fixed a computer use crash when saving screenshots. Teleport to Local now works for Cursor threads.

## 78

Bigger cloud uploads (2026-09-29)

### Changes

- Large attachments, project copies and Mac access output now upload in small parts, so they work on every cloud provider.
- Cursor Cloud threads accept images.
- @-mentions work in Cloud threads.
- Images show a placeholder while they upload.
- The running background command and the diff now share one row above the composer.

## 77

Computer use (2026-09-29)

### Changes

- New: computer use. Agents can see and control desktop apps on your Mac, and a virtual screen in Cloud threads.
- New welcome screen that helps you set up your agents.
- Teleporting a thread back to Cloud no longer fails with "ambiguous Claude session identity".
- The /room-cli skill now works in Cloud threads.
- Fixed the file watcher crashing every 30 seconds.

## 76

Cloud environment (2026-09-28)

### Changes

- New Settings → Cloud environment: add API keys and a setup script that every cloud thread starts with. You can import keys from your Mac.
- Teleport works for worktree threads too.
- Teleport failures now say why, instead of "Internal server error".
- Teleport no longer cancels its own checks halfway.
- /opus and /astra now show only in new threads.

## 75

Model shortcuts (2026-09-28)

### Changes

- Type /opus or /astra to switch model in one step. /local and /cloud pick where a new thread runs.
- Every Local and Cloud agent gets one Cloudroom system prompt. Turn it off in Settings → Advanced.
- Teleport shows an animated arrow in the sidebar the moment you click it.
- Vague thread titles are renamed once, automatically.
- Cloud threads start faster, and the app checks for updates every 5 minutes.

## 74

Instant cloud queue (2026-09-28)

### Changes

- Messages you send while a new cloud thread starts queue instantly and go out in order.
- The chat box stays usable while a cloud thread starts, with no broken loading spinner.
- New cloud Codex threads start about 2–3 s faster.
- Cloud follow-ups reach the agent sooner: no extra check before each one.
- The changes indicator in the chat box is simpler.

## 73

Instant cloud follow-ups (2026-09-28)

### Changes

- Cloud follow-ups send instantly, like Local threads.
- Your first cloud thread starts faster: a ready sandbox waits for you when the app opens.
- Viewing an old cloud thread no longer wakes its sandbox.
- Your Mac’s Cursor login is copied to cloud threads.
- A sign-in card shows when a Local thread’s login expires.

## 72

Faster cloud starts (2026-09-27)

### Changes

- New cloud threads reply faster: the first message no longer waits on a slow cloud check.
- A Cloud thread that needs Claude shows a friendly sign-in card and continues on its own after you sign in.
- Images Codex generates show directly in the chat.
- Deleting a thread also deletes its subagents.
- The Cloud icon stays green after you pick Cloud.

## 71

One-click Claude sign-in (2026-09-27)

### Changes

- Connect Claude takes one click: approve in your browser, no code to paste.
- New cloud accounts can send right away, before their first cloud sandbox starts.
- The sidebar account button opens a quick account menu.
- Cloud threads start faster: unchanged skills are no longer re-uploaded.
- The Relaunch button shows a spinner while Cloudroom restarts.

## 70

Cursor in the cloud (2026-09-27)

### Changes

- Cursor works in cloud threads. Connect it once with a Cursor API key.
- Connect Claude works for cloud threads, even if you still have a cloud VM.
- The Cloud picker only shows agents your cloud threads can run.
- New cloud threads start faster: one is ready as soon as you pick Cloud.
- Cloud icons are lime and a little bolder.

## 69

Open cloud files on your Mac (2026-09-27)

### Changes

- Click a file link in a cloud thread to download it and open it on your Mac.
- The environment picker has one simple Cloud option.
- Cloud threads wait longer between failed start attempts and show clearer errors.
- The sidebar thread menu and mobile chat input are more polished.

## 68

A cloud computer for every thread (2026-09-27)

### Changes

- Each cloud thread gets its own private cloud computer. It sleeps when idle and wakes up when you send a message.
- Cloud thread menus add Open pull request, Push to main, and Copy branch to Mac.
- Your skills and instructions follow you to the cloud, and changes reach running cloud threads within a minute.
- The home panel toggle no longer hides behind the update banner.

## 67

Smoother updates (2026-09-26)

### Changes

- Updates download quietly in the background. A Restart to update banner appears only when the new version is ready.
- Running Local agents pick up where they left off after you restart to update.
- The website download link now shows only if the in-app update fails.
- The mobile chat input is easier to see and tap.

## 66

No account needed (2026-09-26)

### Changes

- Cloudroom works without an account. Local threads, providers, settings, and plugins all work right away. Cloud agents are invite-only: join the waitlist at cloudroom.dev.
- Cloudroom now updates itself. New versions download in the background. Click Relaunch to finish.
- Add remote machines over SSH. Hard Queue: Option+Enter holds a message until all child threads finish.
- Teleport to Local never overwrites your local work and always brings files back. Custom instructions reach every Local and Cloud prompt.
- Clearer Codex errors, context usage for Cursor threads, a new DMG installer, and local features keep working offline.

## 65

Signed and notarized (2026-09-26)

### Changes

- Cloudroom is now signed and notarized by Apple. Download the DMG, drag it into Applications, and open it. No warnings or workarounds.
- Pick a backup harness and model for thread naming in Settings. Claude Code can name threads when Codex fails.
- Connect Claude with an Anthropic API key. Cloud Claude Code runs the same version as your Mac.
- Teleport to Local works for projects that only ran in Cloud. Simpler setup screen and mobile sidebar fixes.
- Beta for Apple Silicon on macOS 13 or later. Updates remain manual.

## 63

Reliable Teleport (2026-09-25)

### Changes

- Teleport runs the exact model and effort you picked locally, such as Opus 5.5 1M High. It checks first that Cloud can run it; if not, the thread stays local and you can pick a Cloud model.
- Teleport errors show the real cause, and Retry works, including for cloud sessions lost after a restart.
- Teleport back to Local, one-click BB thread import, and Pi API key login.
- First-run setup asks for Mac access. Cloud queue fixes. "Room" is now "Cloudroom" everywhere.
- Trusted-tester beta for Apple Silicon on macOS 13 or later. Ad-hoc signed and unnotarized. Updates remain manual.

## 60

Opus 1M in Cloud (2026-09-25)

### Changes

- Claude Code in Cloud now shows plan-only models like Opus 5.5 1M, with their reasoning levels. Connecting Claude sends your Claude plan along with the one-year token.
- Teleport checks that the Cloud VM can run the exact model before moving a thread.
- On touch screens, voice input has a Send button that stops recording and sends.
- Trusted-tester beta for Apple Silicon on macOS 13 or later. Ad-hoc signed and unnotarized. Updates remain manual.

## 58

Copy images and name threads your way (2026-09-24)

### Changes

- Right-click an image and choose Copy Image to copy the real picture. Pasting it into another thread attaches it as an image.
- New Thread naming settings: pick the title model and write your own naming rules. Auto-titles that failed now work.
- Connecting Claude Code in Cloud first uses a one-year token created on your Mac.
- New Cloud threads copy the project to the VM automatically, with a progress notice.
- Errors show their real cause in sync, Claude sign-in, agent crashes, and core rejections.
- Trusted-tester beta for Apple Silicon on macOS 13 or later. Ad-hoc signed and unnotarized. Updates remain manual.

## 56

Sort each sidebar section your way (2026-09-24)

### Changes

- Each sidebar section's Sort by now changes only that section, and is remembered.
- Pinned sorts by most recent activity by default, and can switch to Drag order.
- The cloudroom skill shows first in the slash menu.
- Removed built-in plugins no longer show warnings.
- New Cloud VMs start on the latest core, and failed Teleport handoffs are flagged.
- Trusted-tester beta for Apple Silicon on macOS 13 or later. Ad-hoc signed and unnotarized. Updates remain manual.

## 55

Window dragging and Teleport for every agent (2026-09-24)

### Changes

- You can drag and move the app window again.
- Teleport Claude Code and Cursor threads to Cloud, not just Codex and Pi.
- Teleport to Cloud from the environment menu under the prompt box, or with /teleport.
- A clear banner shows when a newer Cloudroom version is available.
- Errors show their real cause.
- Trusted-tester beta for Apple Silicon on macOS 13 or later. Ad-hoc signed and unnotarized. Updates remain manual.

## 54

Connect Claude and secure Cloud secrets (2026-09-24)

### Changes

- Connect your Claude subscription from the app. The prompt is a small popup on the new-thread screen, with an X to close it.
- Cloud threads get a secure form for secrets, so keys never pass through chat.
- Cloud threads can start outside a project, and queued Cloud messages can steer the agent.
- Idle sessions go to sleep to save resources.
- Claude Code updates itself when it is too old. Claude skill selection is more reliable.
- Chat links open in your default browser. Browser sign-in returns you to the app.
- Trusted-tester beta for Apple Silicon on macOS 13 or later. Ad-hoc signed and unnotarized. Updates remain manual. Fresh-Mac checks remain pending.

## 51

Faster, simpler Teleport (2026-09-23)

### Changes

- Teleport sends only the conversation, your local Git state, and new files mentioned in the conversation. Ignored files such as .env stay on your Mac.
- Stop during Teleport halts the cloud agent and ends remaining uploads.
- Rename or archive a thread while it is teleporting. Archive always wins.
- Teleport progress is a compact status chip you can close when it finishes.
- Cloudroom checks for new versions every 15 minutes.
- Trusted-tester beta for Apple Silicon on macOS 13 or later. Ad-hoc signed and unnotarized. Updates remain manual. Fresh-Mac checks remain pending.

## 45

Claude skills in Local and Cloud (2026-09-23)

### Changes

- Selected Claude skills now load in both Local and Cloud sessions.
- Your original prompt is preserved. Missing or unsupported skills are reported clearly.
- Trusted-tester beta for Apple Silicon on macOS 13 or later. Ad-hoc signed and unnotarized. Updates remain manual. Fresh-Mac checks remain pending.

## 41

Room branding and mobile setup (2026-09-23)

### Changes

- Cloudroom Connect keeps BB Connect attribution and existing remote-access accounts.
- Install the Cloudroom mobile app from your browser. Native BB mobile pairing is no longer promoted in the interface.
- BB Marketplace remains available with its original authors and attribution.
- New agent instructions, default branches, commits, and session labels use Room naming. Existing history, settings, and credentials are preserved.
- Release notes now have a dedicated changelog page and an optional preview in Room.
- Trusted-tester beta for Apple Silicon on macOS 13 or later. Ad-hoc signed and unnotarized. Updates remain manual. Fresh-Mac and physical-phone checks remain pending.

## 34

Guided Codex sign-in (2026-09-22)

### Changes

- Connect your Codex account using OpenAI’s device-code sign-in.
- Keep your saved prompt while signing in. Cloud credentials stay on your VM.
- Requires a Cloudroom core with guided Codex sign-in support.
- Trusted-tester beta for Apple Silicon on macOS 13 or later. Ad-hoc signed and unnotarized. Updates remain manual.
