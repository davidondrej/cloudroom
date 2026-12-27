# Cloudroom Workflows Plugin

Opt-in built-in plugin for running durable, provider-independent multi-agent workflows inside a QuickJS WASM sandbox.

## CLI

```sh
room-cli workflows validate --file ./flow.js
room-cli workflows run --file ./flow.js --args '{"topic":"auth"}'
room-cli workflows status <run-id>
room-cli workflows history <run-id> --cursor 0 --limit 20 > "$ROOM_THREAD_STORAGE/workflows/run.jsonl"
room-cli workflows list
room-cli workflows stop <run-id>
room-cli provider list --environment "$ROOM_ENVIRONMENT_ID" --json
```
