# A-eye (Artificial Eye) for local coding harness

Let an AI coding agent drive your real Chrome, Edge, or Firefox — without headless, without Selenium, without
losing your login sessions. It turns your browser into a tool any local agent can use.

[![License: MIT + Commercial](https://img.shields.io/badge/license-MIT%20%2B%20Commercial-blue.svg)](LICENSE)

### What you can do

| Use case | How |
|---|---|
| **Automate web flows** | Agent fills forms, clicks buttons, checks out on e-commerce sites |
| **Test web apps** | Agent navigates, takes screenshots, reads console/network logs |
| **AI-assisted browsing** | Agent reads page structure, runs JS, extracts data |
| **Record & replay** | Agent records actions as GIFs for debugging or documentation |

```
agent ──MCP stdio / CLI──► bridge (Node) ◄──native messaging or WebSocket──► extension (Chrome / Edge / Firefox)
```

## Built to save context

- **6 tools** with terse schemas, about 700 tokens in total. Set `AEYE_TOOLS=nav,read,act` to expose fewer; `gif` is
  off unless `AEYE_GIF=1` or listed in `AEYE_TOOLS`.
- **`read` returns a compact element list** instead of HTML or screenshots. It has one line per
  interactive element, each with a ref:
  ```
  Shop | http://localhost:3000/ [scroll 0/2361]
  # Checkout
  e4 input "Email" [email]
  e6 select "Country" ="United States" {United States|India}
  e7 checkbox "I agree"
  e9 button "Place order"
  ```
  Links show as `e5 "name"`, without a role word. A page longer than 4000 chars returns the viewport plus a
  list of off-screen sections (`## History e100 +65`); `max=4000` returns the whole page, with `offset=` for more.
  `mode=find q=...` returns just the matches.
  Reading the same page again returns only what changed; `fresh=true` returns it all. Link URLs are shown only for
  unnamed links; `mode=all` and `find` show them all.
- **Actions return `ok`** plus the new URL if the page navigated. Pass `read=true` to get the updated list in
  the same call, which saves a round trip.
- **Screenshots are JPEG**, 512px wide by default, 768px for zooms and full pages (`w` up to 2000) and about 1.6 MP. Pass `save=path` to keep the image out of
  the context entirely. GIFs and uploads go through files on disk, never through the context.
- **Logs are filtered** (`js kind=console|errors|network`): repeated lines are de-duplicated and static assets
  hidden. `kind=errors` merges JS errors with failed requests.
- **`find` folds repeats**: the same link found five times is one line, `e56,e63,e128 "Firefox"`.
- **`aeye run` batches a whole task into one call.** The agent writes a short JS script with `nav`, `read`,
  `act`, ... helpers, loops and conditions, and only what it prints comes back. MCP users can expose it with `AEYE_RUN=1`; it runs the script in Node with full access to the machine.
- **The CLI mode costs nothing until it is used.** A harness without MCP only needs the short `dist/SKILL.md`.

## Setup

Full step-by-step guide, server details and troubleshooting: **[SETUP.md](SETUP.md)**.

Requires Node 18+.

```sh
npm install
npm run build                    # dist/aeye.cjs + dist/chrome, dist/edge, dist/firefox
node dist/aeye.cjs install     # registers the native messaging host (current user only)
```

### Load the extension

| Browser | Steps |
|---|---|
| Chrome | `chrome://extensions` → Developer mode → **Load unpacked** → `dist/chrome` |
| Edge | `edge://extensions` → Developer mode → **Load unpacked** → `dist/edge` |
| Firefox | `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on** → `dist/firefox/manifest.json`, then open the toolbar popup → **Grant site access** |

The Chromium build ships with a fixed key, so its id is stable (`dist/ext-id.json`) and already allowed by
the native host. Temporary add-ons in Firefox are removed when Firefox restarts. To keep the add-on
permanently, sign it as an unlisted add-on (`npx web-ext sign --channel=unlisted`), or use Firefox Developer
Edition with `xpinstall.signatures.required=false`.

The popup shows a green dot when the extension is connected.

### Connect your agent

**MCP clients:** most agents accept the standard config:

```json
{ "mcpServers": { "browser": { "command": "node", "args": ["D:/.Net/Projects/Aeye/dist/aeye.cjs"] } } }
```

**Hermes Agent** (`~/.hermes/config.yaml`):

```yaml
mcp_servers:
  browser:
    command: node
    args: ["D:/.Net/Projects/Aeye/dist/aeye.cjs"]
```

**Pi, or any harness without MCP:** copy `dist/SKILL.md` into its skills folder, or paste it into
`AGENTS.md`. The agent then runs shell commands:

```sh
node dist/aeye.cjs call nav url=localhost:3000 read=true
node dist/aeye.cjs call act a=click ref=e9
node dist/aeye.cjs call act a=fill 'fields={"e4":"ann@x.io","e7":true}'
node dist/aeye.cjs call shot          # prints the path of a temp JPEG
node dist/aeye.cjs tools              # tool reference
```

Environment variables:

| Variable | Effect |
|---|---|
| `AEYE_BROWSER=firefox` | Prefer this browser when several are connected (default: most recently connected) |
| `AEYE_GROUP=name` | Agent group. Each group stays on one browser, gets its own window (and a named tab group on Chromium) once another group is active, and cannot use tabs owned by another group without `force=true`. Default: folder name plus a random suffix for MCP, `cli-<folder>` for CLI calls. A group is released 5 minutes after its last agent leaves. |
| `AEYE_TOOLS=nav,read,act` | Expose only these tools over MCP |
| `AEYE_PORT=47821` | Hub port |

## Tools

| Tool | Purpose |
|---|---|
| `tabs` | list / new / select / close / resize / group. Other tools work on the selected tab. |
| `nav` | URL, `back`, `forward`, `reload`. Waits for load. |
| `read` | `tree` (default), `all` (adds text and landmarks), `text`, `find` (words or `css:` selector). Covers shadow DOM and same-origin iframes. |
| `act` | `click dblclick rclick hover type key fill scroll drag upload wait`, by ref or by screenshot x,y |
| `shot` | viewport, element (`ref`), zoom (`region`), or full page (`full`); `save=path` |
| `js` | Evaluates code in the page (top-level `await` works), or `kind=console\|errors\|network` for logs |
| `gif` | `start`, `stop`, `save path=...`. Records a frame per action, with click markers. |

## How it connects

- **Hub.** The first bridge process to start (the native host or an MCP server) listens on
  `127.0.0.1:47821`. Later processes connect to it as clients, and if the hub process exits the others
  elect a new one. Several agents and several browsers can share the hub.
- **Native messaging (default).** The browser starts the bridge itself through the registered host, so
  nothing needs to be configured. Only this extension's id may connect to the host.
- **WebSocket (fallback).** Paste the output of `node dist/aeye.cjs token` into the panel under
  Connection. In `auto` mode the extension tries native messaging first.

## Safety

- **Every site is open to agents** except the ones on the Blocked list in the panel; there is no approval prompt.
- **Pause** stops all agent actions instantly.
- An **orange glow** marks the tab the agent is controlling.
- **Hub access is restricted**: it listens on 127.0.0.1 only and needs a random token
  (`~/.aeye/token`). Connections that carry a web-page `Origin` are rejected, so websites cannot reach it.
- **Dialogs**: `alert`, `confirm` and `prompt` are auto-answered only in tabs the agent controls, and each
  one is logged.
- **Page content is untrusted.** The MCP server tells the agent this in its instructions.

## Browser differences

| | Chrome / Edge | Firefox |
|---|---|---|
| Input | Trusted events through the debugger API (shows the "debugging this browser" bar; can be turned off in the panel) | Synthetic DOM events, with emulated Enter-to-submit, Tab, Backspace and select-all |
| `js` | Ignores page CSP | Blocked on pages whose CSP forbids `eval` |
| Full-page shot | Debugger API | `tabs.captureTab` |
| Tab groups / side panel | Yes / side panel | No / sidebar |

## Commands

```
node dist/aeye.cjs            MCP server (stdio)
node dist/aeye.cjs serve      headless hub for startup tasks (start-aeye.cmd)
node dist/aeye.cjs call ...   one tool call
node dist/aeye.cjs status     hub, browsers, agents
node dist/aeye.cjs get-chromium | headless [--browser ..] [--setup]
node dist/aeye.cjs install | uninstall | token | tools
npm run check                   type-check
```

## Headless Chrome

Branded Chrome 137+ ignores `--load-extension`, so headless needs one of:

- **Chrome for Testing / Chromium** (no manual step): `node dist/aeye.cjs get-chromium` once, then
  `node dist/aeye.cjs headless --browser testing`.
- **Branded Chrome or Edge**: `node dist/aeye.cjs headless --browser chrome --setup` opens a window on a dedicated profile.
  Enable Developer mode, click *Load unpacked*, choose `dist\chrome`, close it. After that
  `node dist/aeye.cjs headless --browser chrome` starts it headless.

Headless instances report as `chrome-headless`; target them with `AEYE_BROWSER=headless`. They run
on a throwaway profile (`~/.aeye/headless-profile`).
After rebuilding the extension, delete that profile, because Chrome caches the old extension code in it.

## License

MIT License — free for personal, educational, and non-commercial use.
Commercial / business use requires a paid license. Contact [vikasrulez@gmail.com](mailto:vikasrulez@gmail.com).
