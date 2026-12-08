# Codex Goal

Open the Goal panel beside the Paseo composer to see what your agent is working toward and whether the goal is in progress, paused, blocked, or complete. The panel works on desktop and mobile. In chat, ask “What’s the current goal?” to use the Goal Manager tool (`goal_manager`). Agents that receive the tool are prompted to use it for complex or ongoing work.

Codex, Claude Code, configured OpenCode, and Antigravity use their provider’s native goal. Other providers use a goal saved in Paseo and labeled **Paseo plugin goal**. If you switch providers in the same conversation and the destination has no goal, the editor fills in the last unfinished objective. Adopting that objective keeps its elapsed time. When switching from Claude Code or Antigravity to Codex, confirming the handoff also preserves the goal state.

## Setup

Enable plugins on the Paseo host and use Node.js 22.13 or later for the plugin runtime. The minimum Paseo version is 0.17.0. Enable Paseo tool injection and allow Paseo tools for your provider to use Goal Manager in chat. Calls follow the provider’s MCP approval policy.

- **Codex** requires Codex CLI 0.128.0 or later.
- **Claude Code** requires a compatible `/goal` command and a local session transcript on the host. Tested with Paseo 0.19.1 and Claude Code 2.1.337.
- **OpenCode** requires an explicitly configured server. Set `PASEO_OPENCODE_SERVER_URL` and, if the server requires it, `PASEO_OPENCODE_SERVER_PASSWORD` in the provider environment. Use HTTPS for a server outside the local machine because requests can carry the configured password. Chat controls also require the Paseo tool bridge on that server. Tested with Paseo 0.19.1 and OpenCode 2.4.4.

- **Antigravity** requires the native `/goal` command. Tested with Paseo 0.19.1 and Antigravity CLI 1.5.25.

## What you can do

Every provider shows elapsed time the same way. It counts while the goal is active and the agent is running, freezes while paused, and continues after a resume. Editing or appending keeps it, and a new goal resets it.

Every provider that receives Goal Manager can report its current task in the panel. Open **Show full goal** to read the overall objective. Updating a task note leaves the goal and its timer intact. Codex and Claude Code can also add a note to a blocked goal.

- **Codex** supports creating, editing, pausing, resuming, and clearing a goal. Ask in chat to update the objective or append a task while keeping elapsed time, or to start a fresh goal and reset the timer. Codex can resume blocked work when you supply what it needs.
- **Claude Code** displays the native goal and its recorded status, including a blocker reason when available. Use the panel to create, replace, pause, resume, or clear a goal. Pause stops the native run and saves its objective in Paseo. Resume starts that objective again in the same conversation. Goal Manager also supports these actions and appending in chat.
- **OpenCode** also displays native rounds and pause reasons. Create, replace, pause, resume, or clear the goal. Replacing it resets the round count and timer.
- **Antigravity** starts or replaces a native `/goal` and shows when it completes. Use the panel or chat to pause, resume, or clear the goal. Goal Manager acknowledges a chat request and immediately dispatches it. A native command can replace the remainder of the current reply.
- **Paseo plugin goals** work with other providers, including OpenCode without a configured server. You can set, edit, pause, resume, or clear the goal’s tracking status in the panel. Agents that receive Paseo tools can also append to the objective and mark the goal complete in chat. Agent execution follows the provider’s controls.

The panel follows Paseo’s language and offers English and Simplified Chinese. Customize desktop and web panel shortcuts under **Settings → Plugins → Codex Goal**.

## Data access

The plugin reads Codex’s local SQLite goal database, the current Claude Code transcript, and Antigravity’s Paseo timeline. It sends native `/goal` commands to the corresponding session. For configured OpenCode servers, it uses the server’s API with the session ID, goal actions or text, and optional password authentication. The Paseo host stores plugin goals and paused objectives by session, progress notes by goal ID and session, the goal’s elapsed time, and the last unfinished objective for provider switches. Goal text and tool results may be sent to the session’s configured model provider.
