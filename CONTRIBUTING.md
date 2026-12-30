# Contributing

> Release frontend: the full glass, animations, typography, wallpaper and Codex page live in the source tree — `web/src/visuals/`, `web/public/chatgpt/` and the desktop's `client/desktop/visuals/` — and are imported directly by the code (Vite bundles them with content hashes). Exact hashes of these shipped files are recorded in `scripts/public/visual-assets.json`. Private server hooks, credentials and internal documents are not part of the tree. There is one visual set only: do not strip these resources or add simplified substitutes.

**English** · [简体中文](CONTRIBUTING.zh-CN.md)

Thanks for helping out. This project is licensed under Apache-2.0. By opening a pull request you agree that your contribution is released under the same license (Apache-2.0, section 5). There is no separate CLA.

For anything sizeable (a new feature, a dependency swap, a change to data formats or the multi-user model), please open an issue first so we can agree on the approach. Code comments are mostly in Chinese; English is welcome too.

## Repository layout

| Path | What it is |
|---|---|
| `src/` | The server (Node.js ≥ 22.6, ESM, no build step). `agents/` drives each agent, `routes/` is the HTTP API, `runtime/` holds the runtime subsystems, `config/` has configuration and the version number, `modules/` discovers and loads optional modules, `mcp/` has the tools given to agents |
| `web/` | The frontend (Svelte 5 + Vite), loaded by the Android app, browsers and the desktop app |
| `harness/` | dimensio, a multi-provider agent workspace (TypeScript run directly by Node), with its own `web/` |
| `modules/` | Optional modules, each with a `bridge-module.json` manifest: `codex`, `agy` (Antigravity), `dimensio` (wires the harness into the server) and `studio` (Media Studio: image, video, speech and music generation) |
| `android/` | The Android app (WebView shell plus native parts, Gradle) |
| `client/` | The Windows desktop app: `desktop/` (Electron shell), `agent/` (local server setup and launch), `installer/` (Inno Setup), `build/` (packaging) |
| `scripts/server/` | Install, update and migration scripts for Linux and Windows |
| `scripts/public/` | The asset gate and leak scanner (used by CI and the commit hook) |
| `scripts/git-hooks/` | Git hooks (`commit-msg` scans commit messages; `pre-commit` checks that edits to the old settings pages are carried over to the new ones) |
| `docker/`, `Dockerfile`, `docker-compose.yml` | Container deployment |
| `docs/` | Public docs: deployment guides, moving a server to another machine, architecture and multi-user constraints, compliance and outbound connections. Internal design notes and handoff docs are not kept here |

The version number has a single source, `src/config/versions.mjs` (the Android build reads it too). Don't bump it in pull requests; maintainers do that when releasing.

## Running it

The full install guide is in [README.zh-CN.md](README.zh-CN.md) ("不用 Docker 直接装"). For development, use an **isolated instance**, never the one you rely on:

```bash
npm ci && npm --prefix web ci
npm --prefix harness ci && npm --prefix harness/web ci   # only if you work on dimensio
# isolated dev instance: loopback only, no access token, its own port,
# data root and workspace in a temp directory
PORT=8788 BRIDGE_NO_AUTH=1 BRIDGE_DATA_ROOT=/tmp/bridge-dev VAULT_PATH=/tmp/bridge-dev/vault npm start
```

- `BRIDGE_NO_AUTH=1` turns the access token off. Such an instance always listens on 127.0.0.1 only, and refuses to start without an explicit `PORT` (or on 8787, the default production port). Never put a tunnel in front of it.
- `BRIDGE_MODULES_SKIP=all` (or a list such as `codex,studio`) simulates the base edition in a full checkout.
- Frontend: `npm --prefix web run dev` (Vite on port 5173). Its dev proxy forwards `/api` and friends to `http://127.0.0.1:8788`, the instance above; if your backend runs on another port, start Vite with `BRIDGE_API=http://127.0.0.1:<port>`. The proxied backend should be a `BRIDGE_NO_AUTH=1` loopback instance, otherwise every call needs a token.
- To check a build, write it somewhere else (`npx vite build --outDir <temp dir>` from `web/`) instead of overwriting a `public/app/` that is being served.

## Tests

Run them with a clean environment. If your shell sets `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_OAUTH_TOKEN` or similar, unset them first so tests never pick up real credentials or talk to another endpoint.

```bash
# server and modules (module tests need the resolver hook; use Git Bash on Windows)
env -u ANTHROPIC_BASE_URL BRIDGE_CLAUDE_IN_CHROME=0 \
  node --import ./src/modules/register.mjs --test $(find src modules -name "*.test.mjs" -not -path "*/node_modules/*")
# dimensio
npm --prefix harness test
# desktop app
node --test client/desktop/*.test.cjs client/agent/*.test.mjs client/build/*.test.mjs
# asset gate self-test
node --test scripts/public/asset-gate.test.mjs
```

If you changed UI text, also run `node web/scripts/i18n-check.mjs <changed files>` (see below).

## UI text and translations

- In the frontend (`web/src`, `harness/web/src`), every UI string is written as `t('中文原文')` (the Simplified Chinese source text), and the English goes into the matching dictionary (`.js` files under `web/src/i18n/en/`; `.ts` files under `harness/web/src/i18n/en/` for dimensio). Text coming from the server is wrapped in `tr()` where it's displayed.
- See `web/src/i18n/GUIDE.md` for how, and `GLOSSARY.md` in the same folder for terms and tone.
- `node web/scripts/i18n-check.mjs <changed files>` must report 0 LEFTOVER / MISSING / SHADOW. Don't name a local variable `t` (it shadows the translation function).
- The desktop app works the same way: Chinese source text plus English dictionaries (`client/desktop/i18n-en.cjs`, `page-i18n.js`).

## Modules (`modules/`)

- Module code imports the core as `@bridge/core/<path under src>`, never `../../src/…`: relative paths break when a module is installed in the data directory.
- The core must never statically import module code; go through the registry (`getModule(id)` and friends, documented at the top of `src/modules/registry.mjs`). A missing module is just unavailable; the core still starts.
- Same on the frontend: module pages are lazy-loaded through `web/src/modules/pages.js` and never statically imported by the core. The `leaks` list in the build's `bridge-modules.json` must be empty.
- When a module spawns its own node process, pass `--import <core resolver hook>` (`CORE_REGISTER_URL` from `src/modules/core-resolve.mjs`).

## Third-party assets and dependencies (the asset gate)

Only things that can be published go into this repository. **Do not commit:**

- proprietary fonts, or fonts without a clear license;
- pages, styles, icons, animation frames, shaders or screenshots copied or scraped from other products;
- assets from design kits such as Apple's or Figma's;
- photos and illustrations of unknown origin.

You can commit things you made yourself, and open-source assets whose license allows redistribution (fonts under OFL or a similar license). Every new third-party file or dependency gets an entry in `THIRD_PARTY_NOTICES.md` (name, source, license). Dependencies should be under permissive licenses such as MIT, Apache-2.0, BSD or ISC; for anything else (GPL, LGPL, non-commercial, no license…) open an issue first.

Run the gate before committing (CI runs it with `--git`):

```bash
node scripts/public/asset-gate.mjs
git config core.hooksPath scripts/git-hooks   # enables the commit-msg hook, which scans commit messages too
```

The gate checks reserved paths (development-only page directories), content hashes of known third-party files, font license fields, "copied verbatim" markers in code, and leaks (personal home paths, personal email addresses, phone numbers, tunnel and account ids, secret-shaped strings). Any hit fails; fix what the report points at and commit again.

## Private overlays

A deployment can add an overlay directory that is **not part of this repository** (`BRIDGE_OVERLAY_DIR`, or `overlayDir` in `config.json`) holding a few server hooks of its own, for example private endpoints. It carries no frontend assets: the visuals are in the source tree (see above). See `src/runtime/overlay-hooks.mjs`.

When writing code:

- **Everything works without an overlay.** The public build is the complete product; an overlay only adds private server endpoints.
- Server hooks are looked up by name (`overlayHook(name)`). Hook files don't import core modules; callers pass in what the hook needs.
- Never copy overlay files into the repository, and never hard-code a particular deployment's overlay path.

## Claude Code and service terms

- bridge runs Claude Code through the official Claude Agent SDK. **Don't** write code that sends its own requests to the Anthropic API with a subscription (OAuth) token (probes, `/api/oauth/*` calls and the like), and never present a request as coming from Claude Code (its system-prompt identity line, or the beta header used with subscription tokens). The gate fails on both. Limits and usage come only from Claude Code's own traffic: the SDK's rate-limit events, per-turn usage, and the rate-limit headers on responses to Claude Code's own requests. API keys may be used directly, for example to list models once when validating a key.
- The optional account-pool proxy (`src/runtime/claude-upstream.mjs`, off by default) marks the boundary. It only relays requests that Claude Code itself sends: it may swap in another pool account's credential, resend the *same* request unchanged when it is rejected for quota or auth (429 / 401), and read the rate-limit headers on those responses. It never sends requests of its own, never changes the request body, and never adds identity lines or beta headers. Changes to it, or to anything like it, have to stay inside those lines.
- Don't put Claude Code or SDK binaries in the repository or the installers, and don't modify them. Users' machines get the runtime from the official source.
- Don't name features "Claude Code"; use the name only to describe things accurately. Service names and logos are only used to identify those services.
- Users are responsible for complying with the terms of the services they use. If a feature changes how credentials are used, say exactly how in the pull request.

## Multi-user today, teams later: constraints to respect now

Today's model is "one identity = one directory = one owner key (`admin` or `u:<account id>`)". Groups, shared spaces and roles may come later, so new code must not make these assumptions any harder to undo. The full rules and the data layout are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (section 3, in Chinese), which is authoritative; most entry points live in `src/runtime/principal.mjs` and `src/runtime/run-as.mjs`.

1. Keep "who did it" (`ctx.actor`) separate from "whose data it is" (`ctx.scope`). New code shouldn't use `ctx.key` to mean both.
2. Owner keys are created and parsed only through `ownerKey` / `parseOwnerKey`, keyed by the immutable account id (login names can change). Don't build or split `u:<name>` by hand.
3. Check permissions by capability (`can(ctx, …)`). Don't add more `kind === 'admin'` branches.
4. Member, role and quota data lives only in `_system/`, owned by the server process. A workspace's `.bridge/` only holds data its owner may freely edit.
5. Path boundaries go through `allowedRoots(ctx)`, not a new "is it under cwd" in every file. Directory names starting with `_` are reserved for the system.
6. Pools reused per directory (terminals, headless browsers) are keyed by (owner, path), not path alone.
7. Spawn new child processes with `spawnFor(ctx, …)` and get credentials with `credentialFor(actor, scope)`. New code doesn't read the global active-account token directly.
8. Persist permission approvals per session or per person, never in files inside the repository being worked on.
9. Store session references as (owner, sessionId).
10. Data layout changes ship with a migration that doesn't break existing deployments and can be rolled back.
11. Acting for another user, viewing someone else's data, and changing quotas or tiers must leave an audit record. Audit and usage events hold metadata only, never conversation content or credentials.
12. No new global JSON ledgers. New identity, group and permission data goes into one module whose interface could later be backed by a database.

Entry points (details in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)):

- `src/runtime/principal.mjs`: `ownerKey` / `parseOwnerKey` (re-exported by `identity.mjs`), `actorOf` / `scopeOf`, `can`, `allowedRoots` / `fenceViolation`, `poolRef`, `sessionRef`.
- `src/runtime/run-as.mjs`: `spawnFor` / `spawnOptionsFor`, `credentialFor`.
- `src/runtime/layout.mjs`: `MIGRATIONS` / `migrateLayout`. Migrations run at import time from `src/runtime/layout-boot.mjs`, before the data modules load. `config.json` is already in memory by then (read by `config/index.mjs`), so a migration step must not change `config.json` keys that are loaded at import time; leave that to the module that owns the key, at its own initialization.
- `src/runtime/audit-log.mjs`: `appendAudit`, `noteTurnUsage`. Audit metadata only keeps keys listed in `SAFE_META`: when an admin endpoint gains a new editable field, add it there too, or the audit entry only shows the action name. Values that are credentials themselves (invite codes) are stored as a hash prefix only. Usage events carry `billedTo` (per-person totals add up by it, not by scope), and each turn records that turn's own cost, not the session's cumulative `total_cost_usd`. "Viewed someone else's data" is logged after access is granted and the data is handed over.
- `src/runtime/session-visibility.mjs`: session visibility is authorization data and lives only in `_system/`, never in `.bridge/`.
- Pools reused per directory (terminals, headless browsers) must offer a per-owner shutdown (called on account deletion, suspension and downgrade, e.g. `killTermsOf` / `closeBrowsersOf`). Browsers for anyone other than the host identity don't attach to the desktop app's browser partition.
- Server-side git in a member's directory always goes through `gitInvocation` in `src/runtime/member-boundary.mjs` (it turns off the repository settings that can run commands and strips credentials from the environment). Identities without a shell may not write to any path segment named `.git` (`gitInternalsViolation` on the agent side, `protectedTarget` in the file endpoints).

## What not to commit

- `config.json`, `.env`, and any token, key or password (subscription tokens, API keys, tunnel tokens, signing keystores `*.jks` / `signing.properties`);
- runtime data: state files in the data root, uploads, generated media, logs, crash dumps, heap snapshots (most are already in `.gitignore`);
- personal information: your home directory paths, personal email addresses, phone numbers, your own tunnel or account ids, private domains;
- overlay content, proprietary assets, scraped pages;
- build output: `web/dist/`, `public/app/`, `*.apk`, `client/dist/`;
- agent rules that only matter to you: put them in `CLAUDE.local.md` (not committed) instead of editing the public `AGENTS.md`.

Consider committing with your GitHub noreply email address so your real address doesn't end up in public history.

## Pull requests

- One change per pull request. Say what changed and why, list the tests you ran, and include screenshots for UI changes (check both the Chinese and English UI).
- CI must pass (asset gate and leak scan).
- If you touch a data format or configuration, describe how existing deployments migrate and how to roll back.
