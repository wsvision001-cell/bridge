<p align="center">
  <a href="https://agentsdimension.ai"><img src="docs/images/banner-en.webp" alt="Bridge: a self-hosted workspace for AI agents. Visit agentsdimension.ai" width="100%"></a>
</p>

<p align="center">
  <a href="https://agentsdimension.ai"><b>Website</b></a> &nbsp;·&nbsp;
  <a href="https://agentsdimension.ai/download.html"><b>Download</b></a> &nbsp;·&nbsp;
  <a href="https://agentsdimension.ai/try.html"><b>Try it in the browser</b></a> &nbsp;·&nbsp;
  <a href="https://agentsdimension.ai/deploy.html"><b>Deploy</b></a> &nbsp;·&nbsp;
  <a href="https://agentsdimension.ai/changelog.html"><b>Changelog</b></a> &nbsp;·&nbsp;
  <a href="README.zh-CN.md"><b>简体中文</b></a>
  <br><sub>Windows · Linux · Docker · Android · any browser &nbsp;|&nbsp; Apache-2.0</sub>
</p>

Bridge runs **Claude Code, Codex, Antigravity and dimensio** on your own computer or server, and lets you pick them up from your phone, the desktop app or any browser. Agents, files, sessions and credentials stay on the machine that runs it. There are no servers of ours in between, and no telemetry.

<p align="center">
  <a href="https://agentsdimension.ai/apps.html"><img src="docs/images/devices-en.webp" alt="Bridge on a laptop and a phone" width="100%"></a>
</p>

## What you get

<table>
  <tr>
    <td width="50%" valign="top">
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/chat-en-dark.webp"><img src="docs/images/chat-en-light.webp" alt="A Claude Code conversation with the terminal docked beside it"></picture>
      <p><b>Four agents, one place.</b> Claude Code on the official Agent SDK, Codex with your ChatGPT account, Antigravity with your Google account, and dimensio with whichever model provider you like. A dock gives you files, a terminal, a browser and a diff review.</p>
    </td>
    <td width="50%" valign="top">
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/agents-en-dark.webp"><img src="docs/images/agents-en-light.webp" alt="A running workflow with its subagents listed"></picture>
      <p><b>Agents that work together.</b> Send one job to several agents and get their reports back in one conversation. Open any subagent to read what it is doing, answer approvals from your phone, and pick up again after a limit or a dropped connection.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/files-en-dark.webp"><img src="docs/images/files-en-light.webp" alt="The workspace showing a folder of photos"></picture>
      <p><b>A real workspace.</b> Browse, edit and preview your files: images, video, PDF, Office, Markdown, EPUB and code. Share a file or a page with a link, and set a password or an expiry date.</p>
    </td>
    <td width="50%" valign="top">
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/studio-en-dark.webp"><img src="docs/images/studio-en-light.webp" alt="Media Studio with a grid of generated images"></picture>
      <p><b>Media Studio.</b> Images, video, speech and music from the providers you connect, for you and for the agents.</p>
    </td>
  </tr>
</table>

## Install

| | |
|---|---|
| **Windows** 10 / 11 | [Download the installer](https://github.com/Wode44398/bridge/releases/latest). It holds both the server and the desktop app, and needs no administrator rights. |
| **Linux** | One command installs it as a system service on Debian 12, Ubuntu 22.04 or later: [configure yours](https://agentsdimension.ai/deploy.html). |
| **Docker** | One Compose file, all data in one volume. See below. |
| **Android** 7.0+ | Open `<your server address>/download/android` in the phone's browser, then scan the code on your server's screen. |
| **iPhone, iPad, Mac** | Open your server's address in any browser. |

```bash
git clone https://github.com/Wode44398/bridge.git bridge && cd bridge
cp .env.example .env      # set CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY
docker compose up -d --build
docker compose exec bridge npm run -s show-token
```

Open `http://127.0.0.1:8787` and sign in with the token it prints. Guides: [website](https://agentsdimension.ai/deploy.html), and in Simplified Chinese [Linux](docs/deploy-linux.md), [Docker](docs/deploy-docker.md), [Windows](docs/deploy-windows.md).

<details>
<summary><b>Windows: server or client, modules, offline installs</b></summary>

During setup, pick one:

- **Server**: this PC is the host. The full Bridge runs locally, and your phone and other computers connect to it. It starts at sign-in, stays online while plugged in, and **Quit** in the tray hides to the tray unless you choose **Quit and stop server**.
- **Client**: connect to an existing host with a pairing code from its tray menu. Agents run on this PC, and AI requests are relayed through the host.

The installer is the base edition: the Claude page plus the browser, workspace, terminal and extensions. The other pages are modules. Add them in **Settings → Manage plugins**, or download the offline package from the same release and choose **Upload offline package** on that page:

| Offline package | Adds |
|---|---|
| `bridge-module-codex-<version>.zip` | Codex (binaries included) |
| `bridge-module-agy-<version>.zip` | Antigravity (needs Google's `agy` CLI, installed and signed in on this PC) |
| `bridge-module-dimensio-<version>.zip` | dimensio |
| `bridge-module-studio-<version>.zip` | Media Studio |

A module must come from the same release as the installer, and can be uninstalled at any time.

Claude Code is not bundled. An installed copy of the same version is used if there is one; otherwise the runtime is downloaded once from the npm registry (about 116 MB). For offline setups, point `claudeCliPath` in `config.json` (or `BRIDGE_CLAUDE_CLI`) at an existing Claude Code, and turn the download off with `BRIDGE_CLAUDE_CLI_DOWNLOAD=0`.

</details>

<details>
<summary><b>Servers: phone pairing, inviting people, reverse proxies</b></summary>

- **Pair a phone**: `docker compose exec bridge node src/cli.mjs pair --wait`, or `sudo bridgectl pair` without Docker, then scan the code.
- **Invite people**: turn on **Lightweight sharing** in **Settings → Server → Members**, then run `docker compose exec bridge node src/cli.mjs invite`. `invite full --ack` creates a **full trust** account with a shell, which is equivalent to an admin: it can read everyone's chats, files and all credentials on the server.
- **Reverse proxy**: copy the complete Caddy or Nginx configuration from the [deployment guide](https://agentsdimension.ai/deploy.html). Whatever proxy you use, it has to pass on the original `Host` and the visitor’s address (`X-Forwarded-For`, `X-Forwarded-Proto`), drop any incoming `CF-Connecting-IP`, and turn off response buffering, because replies are streamed. Without the address, every visitor looks like the server itself.
- **Update**: `git pull && docker compose up -d --build`, or `sudo bridgectl update`.

</details>

## Privacy

Everything stays on your server, with no telemetry and no automatic error reporting. [docs/COMPLIANCE.md](docs/COMPLIANCE.md) lists every outbound connection and how to turn it off.

## Contributing

Bug reports and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers the isolated dev instance, the test commands and the asset gate; [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains identities, data layout and the multi-user constraints. Coding agents should read [AGENTS.md](AGENTS.md).

To build from source: `npm ci`, then `npm --prefix web ci && npm --prefix web run build`. The Windows installer is described in [client/README.md](client/README.md), and the Android app is in `android/` (Gradle).

## License

[Apache License 2.0](LICENSE). It covers this project's own code; bundled third-party assets are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Bridge is an unofficial project, not affiliated with or endorsed by Anthropic, OpenAI or Google. Claude and Claude Code are trademarks of Anthropic, PBC, and are not part of this project. Service names and logos belong to their owners and are used only to identify those services. You are responsible for complying with the terms of the services you use.
