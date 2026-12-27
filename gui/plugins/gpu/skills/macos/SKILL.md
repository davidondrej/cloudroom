---
name: macos
description: Use a Mac in the cloud with `room-cli macos` for Xcode, iOS and macOS builds, and the iOS Simulator. Needs the user's approval and Cloud Credits.
---

# Cloud Macs

`room-cli macos` starts a separate Mac in the cloud. Your own machine stays where it is; you run commands on the Mac and copy files to and from it. `room-cli mac` is something else: the user's own computer.

## When to use it

- Only for work that needs macOS: Xcode builds and tests, the iOS Simulator, Swift packages for Apple platforms, macOS apps. Do everything else on your own machine. A Mac is expensive.
- If the user's own Mac is within reach and has Xcode, ask which one they prefer. Theirs is free.
- Suggest it to the user first, with what you want to run and roughly how long. Then start it: the user approves in a card that shows the Cloud Credits. That approval covers this thread for 24 hours, while its credits last.

## Workflow

1. `room-cli macos list` shows the price in Cloud Credits and how many Macs are free.
2. `room-cli macos start --purpose "Build and test the iOS app"` asks the user and waits. The purpose is 40 characters at most. A Mac is ready about 30 seconds after the approval. Add `--hours N` to set its length (default 1, at most 2.5). If it says it's still waiting, tell the user and run `room-cli macos wait ID`. Don't end your turn while waiting.
3. `room-cli macos push ID ./MyApp` copies a file or folder to `work/` in the Mac's home folder. Leave out `node_modules`, `Pods`, and build folders: install them on the Mac.
4. `room-cli macos run ID --cwd work/MyApp -- xcodebuild -scheme MyApp -destination 'generic/platform=iOS Simulator' build` runs a command and prints its output. Each command starts fresh in the home folder, so use `--cwd` or `cd DIR && …`.
5. For long builds, add `--detach`, then check with `room-cli macos logs ID COMMAND_ID --follow`.
6. `room-cli macos pull ID work/MyApp/shot.png .` copies results back. In Manual, Auto, and Plan threads it copies only into the thread's folder and leaves out Git, editor, agent, and shell settings (`.git`, `.vscode`, `.claude`, `.mcp.json`, `.bashrc`, and the like).
7. `room-cli macos stop ID` as soon as the macOS work is done. It's charged by the minute until then.

## See the app

There is no screen to see or click. Use the simulator from the terminal, then pull the screenshot and look at it:

```sh
U=$(xcrun simctl list devices available | grep -m1 iPhone | grep -oE '[0-9A-F-]{36}')
xcrun simctl bootstatus "$U" -b
xcrun simctl install "$U" path/to/MyApp.app
xcrun simctl launch "$U" com.example.MyApp
sleep 5; xcrun simctl io "$U" screenshot shot.png
```

To tap and type, write a UI test and run it with `xcodebuild test`.

## Limits

- One Mac per user, and a thread holds a Mac or a GPU, not both. Few Macs exist: if every Mac is in use, try again in a few minutes.
- It stops by itself at its hours or spending limit, or when no command has run for 15 minutes (5 on the Free plan). Its files are deleted then, so pull results first. Each session gets a fresh Mac.
- macOS 27 on Apple silicon, 6 vCPU, 14 GB RAM. Xcode 27.0 is the default; 26.6 to 27.3 are in `/Applications` (`DEVELOPER_DIR=/Applications/Xcode_27.3.app xcodebuild …`). Homebrew, CocoaPods, fastlane, Node, and Python are installed, and `sudo` needs no password.
- It has none of the user's Apple logins or signing certificates. Build for the simulator, or with `CODE_SIGNING_ALLOWED=NO`.
- `room-cli macos help` lists every command.
