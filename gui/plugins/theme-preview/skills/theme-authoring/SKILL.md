---
name: theme-authoring
description: "Create or edit Cloudroom color themes and validate them live in the Theme Preview panel."
---

# Authoring a Cloudroom theme

A Cloudroom theme is a single CSS file defining custom properties.

## Where custom themes live

```sh
room-cli theme dir
room-cli theme list
```

Place each custom theme at `<theme-dir>/<id>/theme.css` (lowercase letters, digits, and dashes).

## Structure

Define light tokens in `:root, .light` and dark overrides in `.dark`:

```css
:root, .light {
  --canvas: #f6f6f4;
  --ink: #121212;
  --primary: #2e6f95;
  --primary-foreground: #ffffff;
}

.dark {
  --canvas: #161618;
  --ink: #e4e4e7;
  --primary: #7ab8d9;
  --primary-foreground: #0e1116;
}
```

Open **Theme Preview** in a split pane while editing. Every save reloads automatically and updates the WCAG contrast badges.

For manifest-contributed themes, see [plugin themes](references/plugin-themes.md).
