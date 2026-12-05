# Codex Goal

View and manage native goals for Codex, Claude Code, and OpenCode beside the Paseo composer. Open the Goal panel on desktop or mobile, or ask your agent to manage the goal in chat through the plugin’s Goal Manager MCP tool (`goal_manager`).

The Codex panel can show the current task, the reason a goal is blocked, and what you can do to unblock it. Select **Show full goal** to see the overall objective. When you switch providers in the same conversation, an empty Goal panel can prefill the last unfinished objective. Confirm to create a native goal in the new session. The original status, timer, rounds, and notes stay with their session.

## Setup

Enable plugins on the Paseo host and use Node.js 22.13 or later for the plugin runtime. The minimum Paseo version is 0.17.0. Enable Paseo tool injection and allow Paseo tools for your provider to use Goal Manager in chat. Calls follow the provider’s MCP approval policy.

- **Codex** requires Codex CLI 0.128.0 or later.
- **Claude Code** requires a compatible `/goal` command and a local session transcript on the host. Tested with Paseo 0.19.1 and Claude Code 2.1.337.
- **OpenCode** requires an explicitly configured server. Set `PASEO_OPENCODE_SERVER_URL` and, if the server requires it, `PASEO_OPENCODE_SERVER_PASSWORD` in the provider environment. Use HTTPS for a server outside the local machine because requests can carry the configured password. Chat controls also require the Paseo tool bridge on that server. Tested with Paseo 0.19.1 and OpenCode 2.4.4.

Other providers show a compatibility notice.

## What you can do

- **Codex** displays elapsed time and supports creating, editing, pausing, resuming, and clearing a goal. Ask in chat to update the objective or append a task while keeping elapsed time, or to start a fresh goal and reset the timer. When you ask Codex to track complex work, the plugin instructs it to keep the objective concise, report the current task, and resume blocked work when you supply what it needs.
- **Claude Code** displays the native goal and its recorded status, including a blocker reason when available. Use the panel between turns to create, replace, or clear an active goal. Goal Manager can also append in chat. Approved chat changes to an active goal interrupt the current turn. With no active goal, changes apply after the turn succeeds. Confirm the result in the panel or with a later read. Claude Code has no timer, pause, or resume controls in the plugin.
- **OpenCode** displays native rounds and pause reasons. Create, replace, pause, resume, or clear the goal. Replacing it resets the round count.

The panel follows Paseo’s language and offers English and Simplified Chinese. Customize desktop and web panel shortcuts under **Settings → Plugins → Codex Goal**.

## Data access

The plugin reads Codex’s local SQLite goal database and goal records from the current Claude Code transcript. It sends native `/goal` commands to the corresponding session. For OpenCode, it uses the configured server’s API with the session ID, goal actions or text, and optional password authentication. The Paseo host stores Codex progress notes by goal ID and the last unfinished objective in conversation metadata for provider switches. Goal text and tool results may be sent to the session’s configured model provider.
