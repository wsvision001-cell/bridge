# Bridge

**English** · [简体中文](README.zh-CN.md)

A self-hosted AI agent workspace. Run Claude Code (and optionally Gemini and dimensio) on your own machine, then use it from the Android app, the Windows desktop app or any browser. Conversations, files, previews and share links all stay on your server, and you can invite friends who each get their own space.

> Unofficial project, not affiliated with or endorsed by Anthropic, OpenAI or Google. Claude and Claude Code are trademarks of Anthropic, PBC. You are responsible for complying with the terms of the services you use through this project.

- **Claude**: powered by the official Claude Agent SDK, with tool use, subagents, context compaction and session resume. A side dock gives you a terminal, files, a browser and a diff review.
- **Workspace**: browse and preview files (images, video, PDF, Markdown, Office), upload, and share links.
- **Multi-user**: invite-code sign-up, a separate directory per account, and per-person control over which agents they can use.
- **Optional modules**: Gemini with image / video / speech / music generation, and dimensio, a multi-provider agent workspace (Anthropic, OpenAI-compatible, Gemini, Kimi, Zhipu, Qwen, MiMo).

## Windows desktop app

Download `bridge-client-setup-<version>.exe` from [Releases](https://github.com/Wode44398/bridge/releases/latest) (releases before 2026.11.24.0643 are in [claude-bridge-releases](https://github.com/Wode44398/claude-bridge-releases/releases)). It installs for the current user, no administrator rights needed. During setup, pick one:

- **Server**: this PC is the host. The full bridge runs locally, and your phone and other computers connect to it.
- **Client**: connect to an existing host (get a pairing code from the host's tray menu). Agents run on this PC, and AI requests are relayed through the host.

The installer does not bundle Claude Code. If the same version of Claude Code is already installed on the PC, the local server uses it; otherwise it downloads the runtime from the official npm registry the first time it starts (about 116 MB, 257 MB unpacked, once; it falls back to npmmirror when the official registry is slow). For offline setups, point `claudeCliPath` in `config.json` (or `BRIDGE_CLAUDE_CLI`) at an existing Claude Code, and turn the download off with `BRIDGE_CLAUDE_CLI_DOWNLOAD=0` or `"claudeCliDownload": false`.

When this PC is the server, it starts at sign-in by default (the server doesn't run while no one is signed in to Windows), stays online while plugged in (it sleeps as usual on battery), and **Quit** in the tray hides to the tray unless you choose **Quit and stop server**.

The installer is the **base edition**: the Claude page plus the shared foundation (browser, workspace, terminal, extensions). Everything else is an optional **module**. Download its offline package from the same release, open **Settings → Extensions → Modules**, choose **Install offline package**, and restart:

| Offline package | Adds |
|---|---|
| `bridge-module-studio-<version>.zip` | Media Studio: image / video / speech / music generation, and Claude's media tools |
| `bridge-module-codex-<version>.zip` | The ChatGPT · Codex page (Codex binaries included) |
| `bridge-module-agy-<version>.zip` | The Antigravity page (requires Google's Antigravity CLI, `agy`, installed and signed in on this PC; not included) |
| `bridge-module-dimensio-<version>.zip` | The dimensio page |

A module package must come from the same release as the installer; packages from other versions are rejected. Modules can be uninstalled or undone at any time. When the desktop app updates itself, installed modules are updated with it.

## Android app

Release builds include the full frontend visuals: glass materials and renderers, all three Claude activity animations, interactive backgrounds, original typography and wallpaper. These resources are bundled locally, including in the offline Android app. Optional modules remain separate packages.

Your server hands out the matching app itself: open `<your server address>/download/android` in the phone's browser. In-app updates only ask the server the app is connected to. With a temporary (trycloudflare) address, the URL changes on every restart; connected apps follow it automatically, and apps that were offline pick up the new address once they're back on the same Wi‑Fi as the server.

## Self-hosting on Linux

Docker Compose and a one-command systemd installer are both supported. The full guide, covering Claude authentication, external access through Cloudflare Tunnel or a reverse proxy, inviting users, optional features and maintenance, is in [README.zh-CN.md](README.zh-CN.md) (Simplified Chinese). The short version:

```bash
git clone https://github.com/Wode44398/bridge.git bridge && cd bridge
cp .env.example .env      # set CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY
docker compose up -d --build
docker compose exec bridge npm run -s show-token
```

Then open `http://127.0.0.1:8787` and sign in with the access token. To connect the phone app, run `docker compose exec bridge node src/cli.mjs pair --wait` and scan the QR code it prints.

To invite friends, turn on sharing in the admin console (**Users**), then run `docker compose exec bridge node src/cli.mjs invite` for a standard account. `invite full --ack` creates a **full trust** account with a shell, which is equivalent to an admin: it can read everyone's chats, files and all credentials on the server.

Without Docker, `scripts/server/install.sh` sets up a systemd service and a `bridgectl` command (`sudo bridgectl pair`, `sudo bridgectl update`). Guides: [docs/deploy-linux.md](docs/deploy-linux.md), [docs/deploy-docker.md](docs/deploy-docker.md) and [docs/deploy-windows.md](docs/deploy-windows.md) (Simplified Chinese).

Behind a reverse proxy, keep the original `Host` header (Caddy does by default; Nginx needs `proxy_set_header Host $host;`; don't set `httpHostHeader` in cloudflared) and turn off response buffering for the SSE streams.

## Privacy

Everything stays on your server. There is no telemetry and no automatic error reporting. Feedback submitted in Settings is stored locally and only forwarded to the developers when a relay is configured, the admin turns forwarding on, and the person submitting opts in. See [docs/COMPLIANCE.md](docs/COMPLIANCE.md) for every outbound connection and how to turn it off.

## Building from source

- **Server and web app**: `npm ci`, then `npm --prefix web ci && npm --prefix web run build` (see the Chinese guide for the full list).
- **Windows installer and module packages**: see [client/README.md](client/README.md): `client\build\stage.ps1` → `node client\build\pack-modules.mjs` → `client\build\make-installer.ps1`. Requires Node 24 and Inno Setup 6.
- **Android app**: `android/` (Gradle).

## Contributing

Bug reports and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md) ([简体中文](CONTRIBUTING.zh-CN.md)): it covers running an isolated dev instance, the test commands, the asset and license gate, and the rules for code that touches Claude Code or multi-user data. Coding agents should read [AGENTS.md](AGENTS.md). [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains identities, owner keys, the data layout and the multi-user constraints.

## License

Apache License 2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE). The license covers this project's own code. Bundled third-party fonts, icons and other assets are listed with their licenses in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The Claude Agent SDK and Claude Code are proprietary software of Anthropic and are not part of this project. Service names and logos are trademarks of their respective owners and are used only to identify those services.
