# Changelog

## 0.9.0

AI access no longer uses a network port, so it can't fail because a port is taken or reserved. It works on Windows, macOS and Linux.

**What to do if you use Claude Code or another outside AI tool:**

1. Reload VS Code after updating.
2. Remove the old entry: `claude mcp remove pelican`
3. Run **Pelican: Copy Claude Code Setup** from the Command Palette.
4. Paste the copied command into a terminal and restart your AI tool.

You only need to do this once. Keep a VS Code window open while using it. Copilot users don't need to do anything.

The `pelican.ai.port` setting was removed.

## 0.8.5

- AI access no longer fails when Windows reserves its port.

## 0.8.4

First public release.
