# Pelican Servers (unofficial)

Work with your [Pelican Panel](https://pelican.dev) game servers from VS Code. Not affiliated with the Pelican project.

## Features

- Edit server files as a workspace
- Server console in the terminal
- Start, restart, stop and kill
- Copy and move files between servers
- Several servers and panels at once
- Optional AI access

## Setup

1. In the panel, go to your profile, then **API Keys**, and create a key (starts with `pacc_`).
2. In VS Code, run **Pelican: Sign In** and enter the panel URL and key.

Your computer must be able to reach both the panel and the node.

## Good to know

- **SFTP:** the extension adds its own SSH key to your account, named "Pelican VS Code extension - SFTP file access". Sign Out removes it. To use only the API, set `pelican.fileAccess` to `api`.
- **Folder scans:** VS Code's built-in **JS/TS Chat Features** reads every folder of a workspace. Choose **Disable (Workspace)** on it to stop that.
- **AI access:** off by default. Once enabled, your AI tool can act on your servers with your API key's permissions, and what it reads goes to your AI provider. It needs no network port: outside tools reach VS Code through a local pipe, so keep a window open.
- **Hidden files:** `.vscode`, `.claude`, `.mcp.json` and `*.code-workspace` on servers are hidden, as they can run programs on your computer. See `pelican.showWorkspaceConfig`.
- **Host keys:** a node's SFTP host key is trusted the first time and must not change afterwards.
- **Console:** commands go to the game server, not to a shell.
- Search across server files, Git and language servers don't work on server folders.
- Files over 100 MiB can't be opened.

## License

AGPL-3.0-or-later
