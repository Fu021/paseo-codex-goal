# Codex Goal for Paseo

[简体中文](README.zh-CN.md)

Codex Goal displays the current goal's elapsed time beside the composer in Codex sessions. Open the button to view its status and full objective, create or edit a goal, pause, resume, or clear it.

The interface follows Paseo's language setting, with Simplified Chinese available and English as the fallback. The Goal button uses eight distinct icons, including when no goal is set or the goal could not be read. The same status colors appear in the desktop popover and mobile sheet. Once a blocker is resolved, you can resume from the Goal panel.

Elapsed time is based on the seconds recorded by Codex. While a goal is active and the session is running, the interface estimates the time since the last recorded update and reconciles it when Codex writes a new total. Pausing stops further goal progress, though the current turn may continue. Editing uses the native `/goal <objective>` command and attempts to activate the goal.

## Provider support

- **Codex** uses the session's native `/goal` command and reads its elapsed time. In Paseo 0.19, switching back to Codex starts a new native session. The earlier goal and its elapsed time stay with the original Codex session.
- **OpenCode** supports creating, replacing, pausing, resuming, and clearing native goals in the panel when Paseo connects to an explicitly configured OpenCode server. Tested with Paseo 0.19.1 and OpenCode 2.4.4. Set `PASEO_OPENCODE_SERVER_URL` and, if needed, `PASEO_OPENCODE_SERVER_PASSWORD` in the OpenCode provider environment. The panel shows native rounds and the reason for a pause when OpenCode provides one. Replacing a goal starts a new goal with a fresh round count. Resuming starts a fresh round budget for the same goal.
- **Other providers** show a compatibility notice. The MCP chat tool and current-task and blocker notes are Codex features.

## Manage goals in chat

Ask Codex to “Start a new Goal to run the regression tests” to clear the old goal and start the timer from zero. Say “Change the current Goal to running the regression tests” or “Add checking the logs to the current Goal” to keep the elapsed time. Both edits activate the current goal, including a goal that was blocked. You can also ask Codex to check, pause, resume, or clear it. The tool guides Codex to track complex work and resume a blocked goal when your reply resolves the blocker. A paused goal stays paused during unrelated chat.

Enable Paseo tool injection under **Settings → your host → Agents** and allow Paseo tools for the Codex provider. Existing sessions pick up the tool when they reopen. The plugin instructs Codex to use `codex_goal_manage` for these chat actions. Codex may ask for approval according to its MCP tool policy. Codex records completion and blockers through its built-in Goal lifecycle.

The plugin prompts Codex to review the goal after a milestone or when new work arrives. Codex can rewrite it to keep the outcome, requirements, and remaining work visible while trimming completed steps. This keeps the same goal and its elapsed time.

The panel shows the current task when Codex reports one. If the goal is blocked, it can show the reason and what you can do. Choose **Show full goal** to read the objective. Notes are saved on the Paseo host with the active goal ID. Reporting a note leaves the native goal, status, and timer intact.

## Keyboard shortcuts

On desktop and web, shortcuts apply while the Goal panel has focus. The defaults are **Enter** to start or save, **Shift+Enter** for a new line, **E** to edit, **P** to pause or resume, **Delete** to open clear confirmation, and **R** to retry after a read or sync failure. On wide layouts, Paseo closes the panel with **Esc**.

Under **Settings → Plugins → Codex Goal**, choose the save binding from its dropdown. To change an edit, pause/resume, clear, or retry binding, click its current key and type one letter or choose **Delete**. Choose **Unassigned** to disable a shortcut. Settings are saved per Paseo host.

These screenshots show the Goal panel in Paseo at desktop and mobile widths using sample data.

| Desktop | Mobile |
| --- | --- |
| ![Desktop preview](assets/desktop.png) | ![Mobile preview](assets/mobile.png) |

![All eight Goal status icons](assets/market.png)

## Installation

Requires Paseo client and daemon 0.17.0 or later, a version of Codex that supports `/goal` (Paseo's minimum is Codex CLI 0.128.0), and a plugin runtime with `node:sqlite` (Node.js 22.13 or later).

Install the reviewed release from the [Paseo plugin marketplace](https://paseo.sh/plugins/fu021/codex-goal). Run the CLI commands on the machine running the Paseo daemon.

```sh
paseo plugin install fu021/codex-goal
paseo plugin ls
```

Enable plugins under **Settings → Plugins** and make sure the daemon can reach the npm registry. To install directly from npm, use `paseo plugin install npm:codex-goal`. Marketplace installations use the version approved by Paseo. Direct npm installations can select a specific release with `npm:codex-goal@<version>`.

### Migrate from the Git edition

If you installed from the former `fu021/codex-goal-ui` listing or directly from Git, run `paseo plugin ls` to identify the existing installation. Record any custom keyboard shortcuts, run `paseo plugin remove <installed-id>` to remove the Git installation, then install `fu021/codex-goal` as shown above. Reapply your shortcuts in **Settings → Plugins → Codex Goal**. Codex stores your goals separately, so they remain available after migration.

Return to any Codex session and find **Goal** in the plugin button area beside the composer. When using a remote host, both the plugin and Codex data must be on that host.

The plugin queries Codex's local SQLite database in read-only mode. It uses the Codex data directory by default and supports `CODEX_HOME`, `CODEX_SQLITE_HOME`, and the top-level `sqlite_home` setting in the user's `config.toml`. If a launch script sets a different data directory for an individual session, point Paseo's Codex Provider environment variables to the same directory.

## Development

For local development, install dependencies and run the checks in this directory:

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

GitHub Actions runs type checking and regression tests on Node.js 22 and 24 for pushes to `main` and pull requests.

If you trust this plugin and have enabled plugins under **Settings → Plugins** in Paseo, run the following commands in the same directory:

```sh
paseo plugin install "$PWD"
paseo plugin ls
```

## Release

Publish new versions through the [codex-goal npm package](https://www.npmjs.com/package/codex-goal). GitHub hosts the source and runs CI on `main`.

The [Stage npm release](.github/workflows/npm-stage.yml) workflow authenticates to npm through GitHub Actions OIDC. In the npm package settings, add `Fu021/paseo-codex-goal` and `npm-stage.yml` as a Trusted Publisher for staging only. A maintainer with npm publish access approves each staged release with two-factor authentication.

1. Update the version in `package.json` and `npm-shrinkwrap.json`. Run the development checks and use `npm pack --dry-run --ignore-scripts` to verify that both listings and all screenshots are included. Push the release commit to `main` and wait for CI to pass.
2. Run `gh workflow run npm-stage.yml --ref main -f version=<version>`. Review the staged package under **Staged Packages** on npm and approve it with two-factor authentication. You can also approve it with `npm stage approve <stage-id>`.
3. On a test daemon, install the exact release with `paseo plugin install npm:codex-goal@<version>`, check that it is running, and exercise the Goal panel.
4. Check whether the Paseo registry already lists the published version or has an open PR for it. If neither exists, use the marketplace bump process in [AGENTS.md](AGENTS.md) to submit a PR for `fu021/codex-goal`. The marketplace serves the new version after Paseo approves and merges the PR.

[npm staged publishing](https://docs.npmjs.com/staged-publishing/) · [Paseo plugin publishing](https://paseo.sh/docs/plugins/publishing)

## License

GPL-3.0-only. See [LICENSE](LICENSE).
