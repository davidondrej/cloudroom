# bapX Workflows Plugin

Opt-in built-in plugin for running durable, provider-independent multi-agent workflows inside a QuickJS WASM sandbox.

## CLI

```sh
bapx-cli workflows validate --file ./flow.js
bapx-cli workflows run --file ./flow.js --args '{"topic":"auth"}'
bapx-cli workflows status <run-id>
bapx-cli workflows history <run-id> --cursor 0 --limit 20 > "$ROOM_THREAD_STORAGE/workflows/run.jsonl"
bapx-cli workflows list
bapx-cli workflows stop <run-id>
bapx-cli provider list --environment "$ROOM_ENVIRONMENT_ID" --json
```
