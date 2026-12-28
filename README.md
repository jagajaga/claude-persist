<p align="center">
  <img src="extension/media/ext-icon.png" width="128" alt="Claude Persist icon">
</p>

<h1 align="center">Claude Persist</h1>

<p align="center">
  Persistent Claude Code sessions for VS Code and code-server.<br>
  Refresh the browser, close the laptop, come back on your phone —<br>
  the session keeps running on the server and the chat picks up where it left off.
</p>

<p align="center">
  <a href="https://open-vsx.org/extension/jaga/claude-persist-vscode"><img alt="Open VSX downloads" src="https://img.shields.io/open-vsx/dt/jaga/claude-persist-vscode?style=flat-square&label=open%20vsx%20downloads&color=blue"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=jaga.claude-persist-vscode"><img alt="VS Code Marketplace installs" src="https://vsmarketplacebadges.dev/installs-short/jaga.claude-persist-vscode.svg?style=flat-square&color=blue"></a>
  <a href="https://github.com/jagajaga/claude-persist/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/jagajaga/claude-persist?style=flat-square&color=blue"></a>
  <a href="https://github.com/jagajaga/claude-persist/actions/workflows/auto-release.yml"><img alt="Build" src="https://img.shields.io/github/actions/workflow/status/jagajaga/claude-persist/auto-release.yml?branch=main&style=flat-square"></a>
  <img alt="MIT licence" src="https://img.shields.io/github/license/jagajaga/claude-persist?style=flat-square">
</p>

---

**Install:** search **Claude Persist** in the Extensions view, or from
[the VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=jaga.claude-persist-vscode)
and [Open VSX](https://open-vsx.org/extension/jaga/claude-persist-vscode).
Your editor picks the build for its platform. The
[listing](https://marketplace.visualstudio.com/items?itemName=jaga.claude-persist-vscode)
has the feature list, requirements, settings and first-run steps; this file is
about how it works and how to hack on it.

This is a community project. It is not affiliated with, or endorsed by,
Anthropic.

![Claude Persist: sessions grouped by folder in the sidebar, a running turn with tool cards, and the composer showing model, branch and permission mode](extension/media/screenshot.png)

## Why

A VS Code extension's processes die with the extension host. In code-server
that host restarts on every page refresh, which is why the official Claude Code
extension loses a live session when you reload
([anthropics/claude-code#36845](https://github.com/anthropics/claude-code/issues/36845)).
Desktop VS Code restarts it too, just less often: on reload, on an extension
update, on a crash.

VS Code solved this for terminals by moving them out of the extension host and
into a process that outlives it. Claude Persist does the same for Claude
sessions: the conversation lives in a daemon, and every window is a disposable
view onto it.

```
browser tab           server
┌───────────────┐   ┌─────────────────────────────────┐
│ webview tabs  │   │  extension host (thin client)   │
│ (disposable)  │◄─►│             │                   │
└───────────────┘   │      Unix socket, or a named    │
                    │      pipe on Windows            │
                    │             ▼                   │
                    │  claude-persist daemon          │
                    │    └─ Claude Agent SDK query()  │
                    └─────────────────────────────────┘
                      owns the sessions and survives
                      everything except the server
```

Every chat event is sequence-numbered and appended to
`~/.claude-persist/sessions/<id>.jsonl`, rotated into `<id>.jsonl.<n>` archives
as it grows. A client attaches with the last sequence number it saw and gets a
replay of what it missed — turns that finished, and permission prompts still
waiting, while nobody was connected. A turn interrupted by a rate limit, or by
the machine restarting, is written to `<id>.pending.json` and re-armed when the
daemon comes back.

Claude Code, Codex and Antigravity do not run under the daemon itself but under
a small process beside it, the keeper (`daemon/src/keeper.ts`), which passes
their lines to whichever daemon is there and holds them while none is. So a turn
goes on when the daemon is updated, restarted or crashes: the next one is given
where the chat stood, what was said since, and the questions still open. A
command asked of your Mac is never run a second time that way.

Only one daemon may run per user. It takes a pid lock, verifies that whoever
holds it is actually serving, and takes over if not. It also watches its own
socket: if an older build unlinks it during an upgrade, it rebinds rather than
staying alive and unreachable.

The lock records the holder's start time beside its pid, because a pid on its
own is not an identity. `~/.claude-persist` outlives the container that wrote
it, while a PID namespace hands numbers out from the bottom again on every
restart — so yesterday's daemon number is routinely some unrelated process
today, and taking over used to SIGTERM it. Signalling now requires proof of
identity; where there is none the lock is simply cleared.

## What it does

The [marketplace listing](https://marketplace.visualstudio.com/items?itemName=jaga.claude-persist-vscode)
has the full list. In short: reload-proof sessions as editor tabs, a chat with
tool cards, diffs, permissions and questions, image and file attachments,
several Claude accounts with automatic rotation and resume when one hits its
rate limit, subagent tracking with per-message attribution, sessions that name
their own tabs, downloads for the files a turn produces, automatic recovery from
an overloaded server, and a UI that works on a phone.

With the [Mac app](https://github.com/jagajaga/claude-persist-apps) open, chats
can also use that Mac: its files, its USB devices and the MCP servers set up on
it. The Mac asks before anything happens; the server only passes the request on.

## Questions people ask

**Where does the daemon run?** On whatever machine the extension host runs on.
Locally that is your machine; over Remote-SSH, in a devcontainer, in Codespaces
or in code-server it is the remote, which is also where your files and your
Claude Code login are. That is the arrangement this is built for.

**Does it clash with the official Claude Code extension?** No. They share
nothing but your login, and both can be installed. This one does not replace
Claude Code; it drives it.

**Does my existing Claude Code setup apply?** Yes. Sessions run through the
Claude Agent SDK with your own configuration directory, so your `CLAUDE.md`,
skills, MCP servers, hooks and permission settings are the ones in effect. No
prompt or tool policy is injected on top, beyond the permission mode you pick in
the panel.

**Which models can I choose?** Whatever the SDK reports for your account, which
is queried rather than hardcoded. `claudePersist.extraModels` adds ids the list
does not include.

**Do sessions survive a server reboot?** The conversation does: it is on disk in
`~/.claude-persist/sessions/`. A turn that was mid-flight is continued when the
daemon comes back. The daemon itself starts again with the first window that
asks for it, or at boot if you install the systemd unit below.

**How do I stop it?** Uninstalling the extension leaves the daemon running until
the machine restarts, because it is deliberately not a child of VS Code. Stop it
with `pkill -f 'claude-persist.*daemon/dist/(main|keeper).js'`, and delete
`~/.claude-persist/` to remove the conversations.

## Build from source

```bash
npm install
npm run build          # tsc for shared, daemon and extension
npm test               # 960 daemon + 371 extension tests
./scripts/package.sh   # -> claude-persist-<version>.vsix, no bundled runtime
```

Node 18 or newer; CI builds and tests on 20 and 22. To run against a checkout
rather than the bundled daemon, point `claudePersist.daemonEntry` at
`daemon/dist/main.js`.

### Repo layout

| Path | What it is |
|---|---|
| `daemon/` | Session daemon: Agent SDK sessions, the newline-delimited JSON socket protocol, event log, permission bridge, accounts and rotation, overload retries and the status-page watch, transcript importer |
| `extension/` | VS Code extension: daemon client, chat webview (`media/`), sidebar tree, panel serializer, the loopback server that hands a file to your browser |
| `shared/` | Wire protocol types and the version constant, shared by both |
| `scripts/package.sh` | Builds a `.vsix`, optionally with a platform runtime |
| `scripts/changelog.sh` | Regenerates `extension/CHANGELOG.md` from tags |
| `scripts/publish-ovsx.sh` | Manual Open VSX publish, for when CI could not |
| `scripts/release-mac.sh` | Builds a release's macOS packages on our own Mac, over ssh, and adds them to the release |
| `scripts/fix-mobile-keyboard.sh` | Patches code-server for Android keyboards |

### Packaging a .vsix

`CP_TARGET` names the platform and selects the matching Claude Code runtime.
Leaving it empty produces the build with no runtime, which drives whatever
Claude Code is already installed:

```bash
CP_TARGET=darwin-arm64 ./scripts/package.sh   # bundles the macOS arm64 runtime
CP_SDK_PLATFORMS=none  ./scripts/package.sh   # no runtime, about 1 MB
```

The runtime ships as one npm package per platform and npm installs only the
host's, so a bundled build has to be packaged on the platform it targets. The
release workflow does exactly that: one runner per target — `linux-x64`,
`linux-arm64`, `darwin-x64`, `darwin-arm64`, `win32-x64` — plus the
runtime-less build, published to both registries. It runs on every push to
main that touches code, and a separate daily job bumps the Agent SDK.

## Running it

The daemon starts itself, detached from VS Code, and replaces itself when the
extension updates. Nothing needs to be installed or supervised.

**Updating does not interrupt anything.** The new daemon starts beside the old
one and takes over the socket and the phone gateway at once: windows and phones
reconnect, in under a second. Chats move with it in the middle of whatever they
are doing, with their agents, background commands and open questions, and the
old daemon leaves. Only a chat waiting for your Mac stays with the old one until
the Mac has answered, and is followed through the new one meanwhile.

The same holds for stopping the daemon and starting it again, and for a crash.
Left with no daemon for an hour, the engines are ended. A chat that has gone
quiet after a move starts the new version's Claude Code with its next message.
`CLAUDE_PERSIST_KEEPER=0` in the daemon's environment turns all this off: a chat
at work then moves when it is done, and a restart interrupts it.

A window that loads a newer extension does this by itself. Without a window:

```bash
node <extensions folder>/jaga.claude-persist-vscode-<version>*/daemon/dist/launch.js
```

Each version runs from its own copy in `~/.claude-persist/versions/` (hard links
where possible), because VS Code deletes the old extension folder. On Windows,
and from a version before 1.0.197, an update waits until no session is running
and restarts the daemon. A turn started by 1.0.197 is finished there first.

- **Logs:** `~/.claude-persist/daemon.log`
- **State:** `~/.claude-persist/` — sessions, uploads, the session registry,
  the active-account choice
- **Logins:** `~/.claude` and `~/.claude-accounts`, which are separate, so
  clearing state does not sign you out

### Security

The daemon listens on a socket in your home directory, mode 0600, and one
process serves every window for your user. Chat transcripts are written to disk
unencrypted, including anything you paste into a conversation — redaction is on
the roadmap, not in the product.

Downloading a file binds an HTTP server on `127.0.0.1` on an ephemeral port, and
only once you press a download button — a session that never downloads never
opens a socket. It serves nothing but files it has granted: a grant is minted
only for a file inside the folders the panel may already read, its token is 256
random bits, it works exactly once, and it expires in five minutes whether used
or not. The URL reaches your browser through the editor's own port forwarding,
which is how a file gets to a phone at all.

A turn parked on an overloaded server asks
[status.claude.com](https://status.claude.com) once a minute, so it can name the
incident and resume when it closes. That is the only request this project makes
to anything other than Claude itself, it carries nothing about you, and it stops
when the turn does.

### Mobile (Android) keyboard

The chat resizes itself to whatever the on-screen keyboard leaves visible, but
only if the platform says what that is. Android browsers overlay the keyboard on
code-server's fixed-position workbench (`resizes-visual` by default) and Firefox
does not report the change to a nested frame at all, so from inside the panel
there is nothing to measure and nothing that can compensate for it.

Run this once on the server, and again after each code-server upgrade:

```bash
./scripts/fix-mobile-keyboard.sh
```

It adds `interactive-widget=resizes-content` to code-server's viewport meta, so
the keyboard shrinks the layout viewport and the whole workbench — editors,
terminals and this extension's composer — stays above it. Hard-reload the
browser afterwards; the HTML is cached.

### Mobile gateway (for the Mac and Android apps)

The daemon can also serve its protocol over a WebSocket, for the
[Mac and Android apps](https://github.com/jagajaga/claude-persist-apps). It is
**off by default**; switch it on with

```bash
echo '{"port": 7790}' > ~/.claude-persist/gateway.json   # then restart the daemon
```

or `CLAUDE_PERSIST_GATEWAY_PORT=7790` for a one-off run. It binds to
`127.0.0.1` only. The apps reach it through code-server's own proxy --
`https://<your-code-server>/proxy/7790/ws` -- so it sits behind whatever
already protects code-server (Authelia, here) and no reverse-proxy rule has to
change.

It serves the same requests as the editor uses, plus a few the phone needs:
`serverStats` (CPU, memory, swap, load, disk), `fsList` / `fsRead` (a
read-only file browser, paged so large files resume on a bad link), and `feed`
(the newest messages across every chat, then live). It is built for a poor
connection: the server pings every ten seconds and lets go of a client that
stops answering; a message sent with a `clientMessageId` is recorded once
however many times a phone retries it, even across a daemon restart; and
`POST /rpc` answers any single request over plain HTTP for networks where
WebSockets keep dying.

#### Task board

Each chat has a task board: a note, the tasks with their stages, and the
decisions waiting on you. The chat's main agent keeps it with a tool of its
own; subagents are refused, and none of it is written to the chat. The phone
follows it with `watchBoard`, without receiving the chat itself.

#### Letting your own assistant ask for work

An assistant you run yourself can use Claude Persist as its hands, over MCP. It
can see your chats, ask for a job, guide a job once you started it, and read
the result. A job starts only when you press **Start** on its card, and a
message to a chat that is not one of its jobs needs a tap each time. It has no
way to answer permissions or decisions, change accounts, or delete anything.

Off unless `~/.claude-persist/hands.json` (mode 600) asks for it:

```json
{ "port": 7791, "host": "127.0.0.1", "key": "<at least 32 random characters>", "name": "Suslik" }
```

The assistant connects to `http://<host>:7791/mcp` with `Authorization: Bearer <key>`.
That port answers nothing else. Keep it off the internet: `host` is for a
private network the two share.

Messages it sends to a job you started are not shown to you first, so treat
**Start** as trusting it with that folder until you stop the job.

#### When the machine is overloaded

The phone is also the way back in when the host is swamped. `processes`
lists the busiest and the biggest processes, and flags any whose working
directory has been deleted (a dev server left behind by a removed worktree is
the usual culprit). `killProcess` signals one process, or a whole tree with the
deepest children first so a watcher cannot respawn what was just killed.
`reapOrphans` kills every orphan in one go and reports how much memory that
frees. Everything is read straight from `/proc`, and no process is spawned to
do it. pid 1, code-server and the daemon itself are always refused, because
killing them would cut the very connection the request came over.

That path is only useful while it survives. The kernel's OOM killer picks by
size, so by default code-server and the daemon are as likely to go as the hog.
Add `"protect": true`:

```bash
echo '{"port": 7790, "protect": true}' > ~/.claude-persist/gateway.json
```

With that set, the daemon uses passwordless sudo (`sudo -n`, never a prompt),
once at startup, to give itself and code-server an `oom_score_adj` of -800 and
to renice every one of their threads to -5. The OOM killer then takes almost
anything else first, and the daemon still gets scheduled under heavy load.
-800 is deliberately not -1000 ("never kill"). Without sudo it logs that and
runs unprotected.

In a Docker container, sudo is not enough: Docker's default capability set
drops the two capabilities this needs, so even root is refused. Add them to
the container and restart it:

```yaml
cap_add: [SYS_RESOURCE, SYS_NICE]   # docker compose; or --cap-add for docker run
```

The kernel only steps in once nothing can be freed, and a machine with swap can
stand still for a long time before that. So on Linux, with `protect` set, the
daemon also looks at memory twice a second. At three quarters of the
container's limit, or with less than 3 GB (at most a tenth) left on the
machine, it ends the largest command a chat has started, and says so in
`daemon.log`. Chats themselves, the editor and your own terminals are never
touched, and nor is a command under half a gigabyte.

### Optional: daemon under systemd

The daemon is self-spawning, but a user unit brings it back after a reboot.
Sessions themselves are on disk and survive regardless; this only saves the
first window from starting it.

```ini
# ~/.config/systemd/user/claude-persist.service
[Unit]
Description=claude-persist session daemon
[Service]
ExecStart=/usr/bin/node /path/to/claude-persist/daemon/dist/main.js
Restart=on-failure
# Only the daemon: the keeper and the turns in it go on without it.
KillMode=process
[Install]
WantedBy=default.target
```

## Roadmap

Slash-command autocomplete, "always allow" permission rules, native
diff-editor integration, AI titles for imported sessions, and redaction of
secrets pasted into the chat.

## License

MIT
