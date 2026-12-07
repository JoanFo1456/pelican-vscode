# Pelican Servers (unofficial)

Edit the files of your [Pelican Panel](https://pelican.dev) game servers as a VS Code workspace, and use their consoles in the VS Code terminal. This is an unofficial extension; it is not affiliated with or endorsed by the Pelican project.

It uses the panel's client API and the Wings console websocket. Nothing needs to be installed or changed on the panel or on Wings; the optional `vscode-open` panel plugin only adds the **Open in VS Code** button.

## Features

- **Pelican** view in the activity bar listing your servers and their state.
- **Open Files** adds a server as a workspace folder (`pelican://...`): browse, edit, create, rename, copy and delete.
- **Open Console** shows live output and sends commands, with line editing and history.
- **Pelican Console** is also a terminal profile: pick it from the terminal **+** dropdown, or make it the default with **Terminal: Select Default Profile**. It opens the server of the focused console or active file, or the only open server folder, and otherwise asks. With it as the default profile, splitting a console gives another one for the same server. Consoles are not restored after a window reload.
- **Start, Restart, Stop** as buttons on each server in the view, shown according to its state; **Kill** is in the right-click menu and asks for confirmation.
- All of these, plus Open Files and Open Console, are in the command palette (**Pelican: ...**). They ask which server, with the one of the current console or file listed first.
- While you work in a server's files: Start, Restart and Stop icons in the editor title bar, a **Pelican** submenu on files and folders in the Explorer, and a power button in the Explorer title.
- A status bar item shows the server and its state whenever a server folder or console is open, and opens a power menu with Open Console (**Pelican: Power...**). With several server folders it follows the active file, or asks. States are refreshed every 30 seconds while the window is focused, and not while the panel is rate limiting.
- **Open in VS Code** from the panel, if it has the `vscode-open` plugin.
- Several panels can be signed in at once.
- **Several servers side by side**: use **Open Files** on another server (or the button at the top of the Pelican view).
- **Copy and move between servers** with the Explorer's own copy, cut, paste and drag and drop, or with **Copy to Server...** / **Move to Server...**.
- The **Pelican** submenu on files also has **Compress**, **Extract**, **Download to Computer**, **Upload from Computer** and **Copy Server Path**.

## Setup

1. In the panel, open your profile (top right menu), go to **API Keys** and create a key. Copy it right away. This is a *client* (account) key and starts with `pacc_`; application keys (`papp_`) do not work here. If you restrict the key to certain IP addresses, include the one this computer uses.
2. In VS Code run **Pelican: Sign In**, then enter the panel URL and the key.

The key is stored in VS Code's secret storage, never in settings or logs. The extension warns before using a plain `http://` panel that is not on this computer.

Your computer must be able to reach both the panel and the node (Wings) address and port, the same as a browser using the panel. Downloads, large uploads and the console connect to the node directly.

Wings only accepts console connections from the panel's address. Enter the same panel URL you use in the browser. If the console is refused, an administrator has to make sure that address is the one in the node's `remote` setting or is listed in its `allowed_origins`.

## SFTP

Files are reached over SFTP. For this the extension creates a key, keeps the private half in VS Code's secret storage and adds the public half to your panel account as "Pelican VS Code extension - SFTP file access (computer)". It never asks for your password. Sign Out removes the key from the account. If you delete the key in the panel, a new one is added once; to not use SFTP, set `pelican.fileAccess` to `api`.

Browsing, reading, saving, renaming, deleting and creating folders then go to the node. Copy, compress, extract and transfers between servers use the API. If SFTP cannot connect, you lack the SFTP permission, or an operation is refused without a reason, the API is used. The **Pelican** output shows which route is used. Set `pelican.fileAccess` to `api` to never use SFTP.

A node's host key is trusted the first time and must stay the same. If it changes, SFTP is not used and you are warned; after a node reinstall run **Pelican: Forget SFTP Host Keys**.

Saves rewrite the file in place, as the panel does, so its permissions are kept. If the connection drops during a save, the content is saved again through the API.

## Rate limit

The panel allows 256 requests a minute per user, shared with your browser. Some extensions read every folder of a workspace, so this extension limits folder listings and file opens to a burst of 30 and then one a second, newest first. Saves and commands are not held back.

When many folders are read within seconds, folders named in `pelican.crawlSkip` and folders three or more levels deep are not read until it stops. Expanding such a folder again loads it. The **Pelican** output shows when this happens.

A known cause is VS Code's built-in **JS/TS Chat Features** extension, which reads every folder of a trusted workspace while telemetry is on. To stop it for the server folder only, search `@builtin jsts-chat-features` in the Extensions view and choose **Disable (Workspace)** from its gear menu. Turning telemetry off also stops it. The extension offers to show it when this happens.

## AI access

Off by default. **Pelican: Enable AI Access** lets AI tools work with your panels; **Pelican: Disable AI Access** turns it off. This extension shows no further permission prompts: your AI client's own permissions are the control, and what your API key may do is the limit. **Results, including file contents, go to your AI provider.**

There are two tools:

- `search`: finds operations of the client API.
- `execute`: runs a short JavaScript function written by the AI, with a `pelican` object (`request`, `servers`, `listFiles`, `readFile`, `writeFile`). It is marked as destructive, so clients can ask before running it.

Use them from Copilot chat (VS Code language model tools), or from Claude Code and other MCP clients: run **Pelican: Copy Claude Code Setup** and run the copied `claude mcp add ...` command in a terminal. It contains a secret token. VS Code must be running. The port stays the same (setting `pelican.ai.port`); with several windows, one of them serves.

Safety:

- Scripts run in QuickJS compiled to WebAssembly, a separate JavaScript engine. They cannot reach your computer: no `require`, `process`, files or network, only the `pelican` object.
- Scripts never see your API key. API and SSH key endpoints, account changes, and endpoints that hand out access tokens or signed links are refused.
- Limits: 60 seconds, 2 seconds of uninterrupted computing, 64 MiB, 100 requests, capped output. Requests share your panel rate limit.
- The server listens on 127.0.0.1 only, requires the token, and refuses requests from web pages.
- Every request is listed in the **Pelican** output.

## Open in VS Code

With the `vscode-open` plugin enabled on the panel, a server's console and file pages have an **Open in VS Code** button. If you are not signed in to that panel yet, VS Code asks you to confirm its address, then receives a new API key (listed in your profile as "VS Code") using a one-time code that expires after 60 seconds. No key needs to be copied. VS Code shows the account and server before keeping the key, and deletes it if you decline. The key is named after your computer, and an earlier one created this way on it is deleted. From the file editor the file is opened too, and from the file list the folder.

Any website can create such a link. Only confirm if you just clicked the button yourself, on the address shown. Links to panels without HTTPS are refused, except on `localhost` and `127.0.0.1`.

## Copying between servers

A folder is compressed on the source, passed through your computer as one archive, and extracted on the target. A single file is passed through as it is. Everything first arrives in a temporary `.pelican-transfer-...` folder and is renamed into place at the end, so cancelling or a failure leaves source and target as they were. A move deletes the original only after every file has been found at the target with the same size.

- Nothing is overwritten without asking. Extract merges folders and asks about files that exist.
- You need enough disk space for the temporary archive on both servers, and on your computer. The archive must fit the target node's upload limit.
- Permissions: copying needs read and download on the source and create and rename on the target; moving also needs delete on the source. Without the archive permission, folders are copied file by file, which is much slower.
- Cancelling cannot interrupt a compression or extraction already running on a node; the extension waits for it and then cleans up. If VS Code is closed during a transfer, delete the leftover `.pelican-transfer-...` items by hand.

## Requests and rate limits

At idle the extension asks for the state of each open server folder every 30 seconds while the window is focused (2 requests a minute per folder). The Pelican view asks once per server when it is drawn, at most once a minute. Copying a file between servers takes about 10 requests, a small folder about 11, and a move adds two per folder to verify it.

The panel limits each account to 256 API requests a minute by default, shared with your browser. Folder listings and file contents are cached briefly, missing files are remembered for a minute, and when the limit is reached requests wait instead of failing. The extension downloads a file only when VS Code or another extension asks to read it. To see which files are read, set the log level to Debug (**Developer: Set Log Level**) and open the **Pelican** output.

## Permissions

Everything is limited to what your account may do on each server. Missing subuser permissions show up as "Permission denied" errors.

## Limitations

- The console is the **game server's standard input**, not a shell. You cannot run operating system commands in it.
- **No content search** or quick file search across a server: VS Code's search does not work on these folders.
- No change notifications. Run **Pelican: Refresh** to see changes made by the game server or other people. VS Code still checks the modification time when you save.
- Extensions that need files on your disk (language servers, Git, debuggers) mostly do not work on `pelican://` folders.
- Files over 100 MiB cannot be opened. Writes over 4 MiB are uploaded to the node and limited by the node's upload limit.
- Adding the first workspace folder to an empty window makes VS Code reload extensions, which closes open consoles.
- Nodes or panels with certificates your system does not trust are not supported.

## Development

```
npm install
npm test
npm run typecheck
npm run package
```

## Credits

The idea of a VS Code extension for a game server panel comes from [FeatherPanel](https://featherpanel.com). No code from it is used here.

## License

AGPL-3.0-or-later. See `LICENSE`.
