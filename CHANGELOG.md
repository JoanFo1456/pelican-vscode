# Changelog

## 0.8.3

- The crawl notification explains how to disable the cause for this workspace only.

## 0.8.2

- When VS Code's built-in JS/TS Chat Features is the likely cause of a crawl, a notification offers to show it so you can disable it.

## 0.8.1

- SFTP is set up without asking; `pelican.fileAccess: api` opts out. A key deleted in the panel is added again, once.
- A workspace crawl is only noted in the Pelican output, and is stopped over SFTP too.

## 0.8.0

- Files are read and changed over SFTP when possible, which does not use the panel rate limit. Copy, compress and extract still use the API, as does everything when SFTP cannot connect.

## 0.7.2

- Something walking the whole server folder can no longer use up the panel rate limit: folder listings and file opens have their own budget, the newest request goes first, and large folders are skipped during a crawl (setting `pelican.crawlSkip`).
- The sidebar says it is rate limited instead of claiming there are no servers.

## 0.7.1

- Administrators see every server they can access.

## 0.7.0

- AI access (off by default): `search` and `execute` tools over a local MCP server and as VS Code language model tools.
- Requires VS Code 1.95 or newer.

## 0.6.0

- "Pelican Console" terminal profile.
- Fixed rate limit errors when the panel asks to wait 0 seconds, and cancel being reported as an unreachable node.
- Moves use far fewer requests to verify, and window focus changes no longer poll.

## 0.5.0

- Copy and move files and folders between servers, with progress and cancel.
- Compress, Extract, Download, Upload and Copy Path in the Explorer menu.
- Button to open another server's folder.

## 0.4.0

- Links from the panel's file pages open that file or folder.
- Opening a server folder uses far fewer requests; rate limits are waited out instead of shown as errors.
- File contents are cached while unchanged, and downloads can be traced in the "Pelican" log at Debug level.
- Signing in from a link shows the account before keeping the key, and names the key after this computer.

## 0.3.0

- Control the server while editing its files: editor title buttons, Explorer menu and title button.
- The status bar item is shown whenever a server folder is open, with the current state.

## 0.2.0

- Open a server from the panel's "Open in VS Code" button (needs the `vscode-open` panel plugin).
- Inline Start, Restart and Stop buttons that follow the server state.
- Server commands in the command palette, with a server picker.
- Status bar power menu for the focused console.
- The console shows only server output and real problems.

## 0.1.0

First version.

- Sign in to one or more panels with a client API key.
- Server list with state and power actions.
- Server files as a VS Code workspace.
- Server console in the VS Code terminal.
