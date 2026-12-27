Let any agent in a Local thread, or a Cloud thread with Mac access, see and control desktop apps, like a person would. Agents read each app's buttons and fields, click, type, and check the result, in the background with their own cursor.

## What you get

- Computer use for every harness and model, through `room-cli computer-use`.
- A card that asks you once per thread before an agent controls desktop apps: allow for this thread or deny.
- A Settings section for macOS permissions and driver status.

## How it works

The plugin downloads a pinned, verified [Cua Driver](https://github.com/trycua/cua) the first time an agent uses it. It runs as part of Cloudroom, so the macOS permissions for controlling apps and Screen Recording go to Cloudroom only.

## Requirements

macOS 14 or later, Windows 11, or a Linux machine with a desktop session.
