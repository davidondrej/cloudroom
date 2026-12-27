# Plugin-provided themes

Plugins can ship themes via `package.json`:

```json
{
  "room": {
    "themes": [
      { "id": "ocean", "name": "Ocean", "css": "./themes/ocean.css" }
    ]
  }
}
```

Cloudroom registers plugin themes under `plugin:<pluginId>:<themeId>`.
