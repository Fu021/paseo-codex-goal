import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { loadTypeScript } from "./load-typescript.mjs";

const goal = loadTypeScript(new URL("../shared/goal.ts", import.meta.url));
const claude = loadTypeScript(new URL("../server/claude.ts", import.meta.url), {
  modules: { "../shared/goal": goal },
});
const store = loadTypeScript(new URL("../server/store.ts", import.meta.url), {
  modules: { "../shared/goal": goal },
});
const shortcuts = loadTypeScript(new URL("../shared/shortcuts.ts", import.meta.url));
const antigravity = loadTypeScript(new URL("../server/antigravity.ts", import.meta.url), {
  modules: { "../shared/goal": goal },
});
const timer = loadTypeScript(new URL("../server/timer.ts", import.meta.url), {
  modules: { "../shared/goal": goal },
});
const pluginGoal = loadTypeScript(new URL("../server/plugin-goal.ts", import.meta.url), {
  modules: { "../shared/goal": goal },
});
let createStoppedCodexGoal;
const { default: contribute } = loadTypeScript(new URL("../index.server.ts", import.meta.url), {
  modules: {
    "./shared/goal": goal, "./shared/shortcuts": shortcuts, "./server/store": store,
    "./server/opencode": {}, "./server/claude": claude,
    "./server/antigravity": antigravity, "./server/plugin-goal": pluginGoal, "./server/timer": timer,
    "./server/codex-handoff": { createStoppedCodexGoal: (...args) => createStoppedCodexGoal(...args) },
  },
});

const sessionId = "11975d69-53aa-4770-87ca-06d8b9b0f948";
const firstId = "9a768855-88c0-4e11-8081-35f8a1076783";
const secondId = "a226ba14-484d-4802-b68b-88252f583976";

function record(uuid, attachment, extra = {}) {
  return { type: "attachment", sessionId, isSidechain: false, uuid, attachment: { type: "goal_status", ...attachment }, ...extra };
}

test("Claude reads only complete records for the current session and distinguishes terminal states", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "codex-goal-claude-test-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace");
  const config = join(root, "config");
  const project = join(config, "projects", cwd.replace(/[^a-z0-9]/gi, "-"));
  await mkdir(project, { recursive: true });
  await mkdir(cwd);
  const transcript = join(project, `${sessionId}.jsonl`);
  const start = record(firstId, { sentinel: true, met: false, condition: "First goal" });
  const readState = () => claude.readClaudeGoal(cwd, config, sessionId, new AbortController().signal);
  const read = async () => (await readState()).goal;
  const append = (entry) => appendFile(transcript, `${JSON.stringify(entry)}\n`);
  await writeFile(transcript, `${JSON.stringify(start)}\n`);
  assert.deepEqual(await read(), { id: firstId, objective: "First goal", status: "active", seconds: null });

  await append(record(secondId, { met: false, condition: "First goal", reason: "Still working" }));
  await append({ type: "user", message: "样例".repeat(32_000) });
  assert.equal((await read()).status, "active");
  await append(record(secondId, { met: true, condition: "First goal" }, { isSidechain: true }));
  await append(record(secondId, { met: true, condition: "First goal" }, { sessionId: secondId }));
  assert.equal((await read()).status, "active");
  await append(record(secondId, { met: true, condition: "First goal" }));
  assert.equal((await read()).status, "complete");
  await append(record(secondId, { sentinel: true, met: false, condition: "Second goal" }));
  assert.equal((await read()).id, secondId);
  await append(record(firstId, { met: false, failed: true, condition: "Second goal", reason: "No access" }));
  assert.deepEqual(await read(), {
    id: secondId, objective: "Second goal", status: "blocked", seconds: null, reason: "No access",
  });
  await append(record(firstId, { sentinel: true, met: true, condition: "Second goal" }));
  assert.deepEqual(await readState(), { goal: null, clearedObjective: "Second goal" });
  await appendFile(transcript, JSON.stringify(start));
  assert.equal(await read(), null);
  await appendFile(transcript, "\n");
  assert.equal((await read()).id, firstId);
  await append({ type: "attachment", sessionId, isSidechain: false, attachment: { type: "goal_status" } });
  await assert.rejects(read, (error) => error.code === "claudeVersion");
});

test("Claude commands require session capability, protect against stale changes, and never send unsupported operations", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "codex-goal-claude-commands-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace");
  const config = join(root, "config");
  const project = join(config, "projects", cwd.replace(/[^a-z0-9]/gi, "-"));
  await mkdir(project, { recursive: true });
  await mkdir(cwd);
  const transcript = join(project, `${sessionId}.jsonl`);
  await writeFile(transcript, "");
  const database = new DatabaseSync(join(root, "goals_1.sqlite"));
  try {
    database.exec(`CREATE TABLE thread_goals (
      thread_id TEXT PRIMARY KEY, goal_id TEXT, objective TEXT, status TEXT,
      time_used_seconds INTEGER, updated_at_ms INTEGER
    )`);
    database.prepare("INSERT INTO thread_goals VALUES (?, ?, ?, ?, ?, ?)").run(
      "codex-thread", "codex-goal", "Test results", "active", 42, Date.now(),
    );
  } finally {
    database.close();
  }
  const agent = {
    id: "agent", provider: "codex", cwd, runtimeInfo: { sessionId: "codex-thread" }, status: "idle", metadata: {},
  };
  const sent = [];
  let loseTranscriptOnClear = false;
  const handle = {
    refresh: async () => ({ agent }),
    commands: async () => ({ commands: [{ name: "goal", kind: "skill" }] }),
    setMetadata: async (patch) => Object.assign(agent.metadata, patch),
    send: async (text, options) => {
      if (options.activeTurnBehavior === "interrupt") {
        await finishTurn(agent.activeTurn.turnId, { kind: "canceled", reason: "interrupted" });
      }
      assert.equal(agent.activeTurn, undefined);
      sent.push(text);
      const condition = text.slice("/goal ".length);
      if (condition === "clear" && loseTranscriptOnClear) {
        await rename(transcript, `${transcript}.saved`);
        return;
      }
      await appendFile(transcript, `${JSON.stringify(record(randomUUID(), {
        sentinel: true, met: condition === "clear",
        condition: condition === "clear" ? agent.metadata["codex-goal.handoff"].objective : condition,
      }))}\n`);
    },
  };
  const paseo = {
    agents: { ref: () => handle },
    config: { get: async () => ({
      config: { providers: {
        codex: { env: { CODEX_HOME: root, CODEX_SQLITE_HOME: root } },
        claude: { env: { CLAUDE_CONFIG_DIR: config } },
      } },
    }) },
  };
  const hookContext = { paseo, signal: new AbortController().signal };
  const handlers = new Map();
  const hooks = new Map();
  const stop = contribute({
    registerSettings() {},
    handle: (rpc, handler) => handlers.set(rpc.name, handler),
    addHook: (name, handler) => {
      hooks.set(name, handler);
      return () => {};
    },
  });
  context.after(stop);
  const read = (provider = "claude") => handlers.get(goal.readGoal.name)({ agentId: "agent", provider }, { paseo });
  const change = (snapshot, action) => handlers.get(goal.changeGoal.name)({
    agentId: "agent", provider: "claude", threadId: snapshot.threadId, expected: snapshot.goal, action,
  }, { paseo });

  const handoff = { provider: "codex", threadId: "codex-thread", objective: "Test results", status: "active" };
  const sourceGoal = (await read("codex")).goal;
  assert.equal(sourceGoal.seconds, 42);
  assert.deepEqual(agent.metadata["codex-goal.handoff"], handoff);
  agent.provider = "claude";
  agent.runtimeInfo = { sessionId };
  assert.deepEqual(await read("codex"), { error: "sessionChanged" });

  const empty = await read();
  assert.equal(empty.goal, null);
  assert.deepEqual(empty.handoff, { ...handoff, seconds: 42 });
  const { tools: [tool], appendSystemPrompt: [instructions] } = await hooks.get("agent.open.before")({
    request: { provider: "claude", purpose: "interactive", background: false, tools: [] },
  });
  assert.equal(tool.name, "goal_manager");
  assert.doesNotMatch(`${tool.description} ${instructions}`, /Codex|update_goal/);
  assert.equal(tool.input.safeParse({ action: { kind: "pause" } }).success, true);
  const invokeRaw = (action) => tool.execute({ action }, {
    agent: { id: "agent" }, paseo, signal: new AbortController().signal,
  });
  const invoke = async (action) => {
    const result = await invokeRaw(action);
    if (result.structuredContent?.change?.state !== "accepted" || action.kind === "read") return result;
    for (let attempt = 0; attempt < 50; attempt++) {
      await delay(30);
      const state = await invokeRaw({ kind: "read" });
      if (state.structuredContent?.change?.state !== "accepted") return state;
    }
    assert.fail("Claude Goal request did not settle");
  };
  assert.deepEqual(await invoke({ kind: "read" }), {
    structuredContent: { goal: null, progress: null, handoff: { ...handoff, seconds: 42 } },
  });
  assert.deepEqual(sent, []);
  const active = await change(empty, { kind: "set", objective: handoff.objective });
  assert.equal(active.goal.objective, handoff.objective);
  assert.equal(active.goal.seconds, 42);
  assert.notEqual(active.goal.id, sourceGoal.id);
  assert.equal(active.handoff, undefined);
  assert.deepEqual(agent.metadata["codex-goal.handoff"], {
    provider: "claude", threadId: sessionId, objective: "Test results", status: "active",
  });

  agent.status = "running";
  assert.deepEqual(await invoke({ kind: "read" }), { structuredContent: { goal: active.goal, progress: null } });
  const task = { kind: "task", task: "Review the results" };
  const report = (goalId, progress = task) => invokeRaw({ kind: "progress", goalId, progress });
  const timerBeforeProgress = { ...agent.metadata["codex-goal.timer"] };
  assert.match(instructions, /use progress alone/);
  assert.equal(tool.input.safeParse({ action: { kind: "progress", goalId: active.goal.id, progress: task } }).success, true);
  assert.deepEqual((await report(active.goal.id)).structuredContent, { goal: active.goal, progress: task });
  assert.deepEqual(agent.metadata["codex-goal.timer"], timerBeforeProgress);
  assert.deepEqual((await read()).progress, task);
  assert.deepEqual(sent, ["/goal Test results"]);
  assert.deepEqual(await change(active, { kind: "clear" }), { error: "claudeTurnActive" });
  agent.status = "idle";
  assert.deepEqual(await change(active, { kind: "set", objective: "off" }), { error: "claudeObjective" });
  assert.deepEqual(await change(empty, { kind: "clear" }), { error: "goalChanged" });
  assert.equal((await change(active, { kind: "clear" })).goal, null);
  assert.deepEqual(sent, ["/goal Test results", "/goal clear"]);
  assert.equal(agent.metadata["codex-goal.handoff"], null);

  function startTurn(turnId) {
    agent.status = "running";
    agent.activeTurn = { turnId };
  }
  async function finishTurn(turnId, outcome = { kind: "completed" }) {
    agent.status = "idle";
    delete agent.activeTurn;
  }
  async function completeCurrent() {
    const current = (await read()).goal;
    await appendFile(transcript, `${JSON.stringify(record(randomUUID(), {
      met: true, condition: current.objective,
    }))}\n`);
  }
  startTurn("create");
  const created = (await invoke({ kind: "create", objective: "Test from chat" })).structuredContent;
  assert.equal(created.goal.objective, "Test from chat");
  assert.equal(agent.activeTurn, undefined);
  assert.equal(created.progress, null);
  assert.match((await report(active.goal.id)).text, /goalChanged/);

  await completeCurrent();
  startTurn("append");
  const appended = (await invoke({ kind: "append", objective: "Review logs" })).structuredContent.goal;
  assert.notEqual(appended.id, created.goal.id);
  assert.equal(appended.objective, "Test from chat\n\nReview logs");

  await completeCurrent();
  const listCommands = handle.commands;
  startTurn("request-turn");
  handle.commands = async () => {
    startTurn("unrelated-turn");
    return listCommands();
  };
  assert.match((await invoke({ kind: "set", objective: "Do not move this request to the next turn" })).text, /claudeTurnActive/);
  handle.commands = listCommands;
  await finishTurn("unrelated-turn");
  assert.equal(sent.length, 4);

  assert.equal((await change(await read(), { kind: "set", objective: "Ready to clear" })).goal.objective, "Ready to clear");
  assert.equal((await change(await read(), { kind: "clear" })).goal, null);
  assert.equal((await read()).goal, null);
  assert.deepEqual(sent.slice(2), [
    "/goal Test from chat",
    "/goal Test from chat\n\nReview logs",
    "/goal Ready to clear",
    "/goal clear",
  ]);

  const activeFromPanel = await change(await read(), { kind: "set", objective: "Working" });
  startTurn("replace-active");
  const replacement = (await invoke({ kind: "set", objective: "New active goal" })).structuredContent;
  assert.equal(replacement.goal.objective, "New active goal");
  assert.notEqual(replacement.goal.id, activeFromPanel.goal.id);
  assert.equal(agent.activeTurn, undefined);
  startTurn("append-active");
  const appendedActive = (await invoke({ kind: "append", objective: "Keep this too" })).structuredContent;
  assert.equal(appendedActive.goal.objective, "New active goal\n\nKeep this too");
  assert.equal(agent.activeTurn, undefined);
  startTurn("clear-active");
  assert.equal((await invoke({ kind: "clear" })).structuredContent.goal, null);
  assert.equal(agent.activeTurn, undefined);
  assert.equal(agent.metadata["codex-goal.handoff"], null);

  const toClear = await change(await read(), { kind: "set", objective: "Keep the goal until a clear is recorded" });
  loseTranscriptOnClear = true;
  assert.deepEqual(await change(toClear, { kind: "clear" }), { error: "unconfirmed" });
  assert.equal((await read()).goal, null);
  assert.equal(agent.metadata["codex-goal.handoff"].objective, toClear.goal.objective);
  await rename(`${transcript}.saved`, transcript);
  assert.deepEqual((await read()).goal, toClear.goal);
  loseTranscriptOnClear = false;

  startTurn("pause-from-panel");
  const paused = await change(toClear, { kind: "pause" });
  assert.deepEqual(paused.goal, { ...toClear.goal, status: "paused" });
  assert.equal(agent.activeTurn, undefined);
  assert.equal(sent.at(-1), "/goal clear");
  assert.deepEqual((await read()).goal, paused.goal);
  assert.deepEqual(await change(toClear, { kind: "resume" }), { error: "goalChanged" });

  startTurn("unrelated-chat");
  await finishTurn("unrelated-chat");
  assert.deepEqual((await read()).goal, paused.goal);
  const resumed = await change(paused, { kind: "resume" });
  assert.equal(resumed.goal.objective, paused.goal.objective);
  assert.equal(resumed.goal.status, "active");
  assert.notEqual(resumed.goal.id, paused.goal.id);

  startTurn("pause-from-chat");
  const pausedFromChat = (await invoke({ kind: "pause" })).structuredContent.goal;
  assert.equal(pausedFromChat.status, "paused");
  assert.equal(pausedFromChat.id, resumed.goal.id);
  startTurn("resume-from-chat");
  const resumedFromChat = (await invoke({ kind: "resume" })).structuredContent;
  assert.equal(agent.activeTurn, undefined);
  assert.equal(resumedFromChat.goal.status, "active");
  assert.equal(resumedFromChat.goal.objective, pausedFromChat.objective);
  assert.notEqual(resumedFromChat.goal.id, pausedFromChat.id);
  assert.equal((await change(await read(), { kind: "clear" })).goal, null);
  assert.equal((await read()).goal, null);

  const newGoal = await change(await read(), { kind: "set", objective: "Pause and clear" });
  const pausedToClear = await change(newGoal, { kind: "pause" });
  assert.equal(pausedToClear.goal.status, "paused");
  const commandCount = sent.length;
  assert.equal((await change(pausedToClear, { kind: "clear" })).goal, null);
  assert.equal((await read()).goal, null);
  assert.equal(sent.length, commandCount);

  const blockedClaude = await change(await read(), { kind: "set", objective: "Verify publication" });
  await appendFile(transcript, `${JSON.stringify(record(randomUUID(), {
    failed: true, met: false, condition: blockedClaude.goal.objective, reason: "Approval required",
  }))}\n`);
  assert.equal((await read()).goal.status, "blocked");
  assert.match((await report(blockedClaude.goal.id)).text, /progressStatus/);
  const blocker = { kind: "blocked", reason: "The release is staged", userAction: "Approve the staged release" };
  assert.deepEqual((await report(blockedClaude.goal.id, blocker)).structuredContent.progress, blocker);
  assert.deepEqual((await read()).progress, blocker);

  const source = await change(await read(), { kind: "set", objective: "Keep the handoff paused" });
  assert.equal(source.progress, null);
  const sourcePaused = await change(source, { kind: "pause" });
  const legacyHandoff = { provider: "claude", threadId: sessionId, objective: sourcePaused.goal.objective };
  agent.metadata["codex-goal.handoff"] = legacyHandoff;
  agent.provider = "codex";
  agent.runtimeInfo = { sessionId: "fresh-codex-thread" };
  const destination = await read("codex");
  assert.equal(destination.goal, null);
  assert.deepEqual(destination.handoff, { ...legacyHandoff, status: "paused", seconds: 0 });
  const adoptFromPanel = (handoff) => handlers.get(goal.changeGoal.name)({
    agentId: agent.id, provider: "codex", threadId: destination.threadId, expected: null,
    handoff, action: { kind: "set", objective: handoff.objective },
  }, { paseo });
  createStoppedCodexGoal = async ({ threadId, objective, status }, signal, checkDestination) => {
    assert.equal(agent.runtimeInfo.sessionId, threadId);
    assert.ok(!signal.aborted);
    await checkDestination();
    const database = new DatabaseSync(join(root, "goals_1.sqlite"));
    try {
      database.prepare("INSERT INTO thread_goals VALUES (?, ?, ?, ?, ?, ?)").run(
        threadId, randomUUID(), objective, status, 0, Date.now(),
      );
    } finally {
      database.close();
    }
  };
  const commandsBeforeHandoff = sent.length;
  handle.commands = async () => ({ commands: [{ name: "goal", kind: "command" }] });
  assert.deepEqual(await adoptFromPanel({ ...destination.handoff, status: "active" }), { error: "goalChanged" });
  const adopted = await adoptFromPanel(destination.handoff);
  assert.equal(adopted.goal.status, "paused");
  assert.equal(adopted.goal.objective, sourcePaused.goal.objective);
  assert.equal(adopted.goal.seconds, 0);
  assert.equal(sent.length, commandsBeforeHandoff);
  assert.deepEqual(await adoptFromPanel(destination.handoff), { error: "goalChanged" });

  const blockedObjective = "Keep the handoff blocked";
  for (const attachment of [
    { sentinel: true, met: false, condition: blockedObjective },
    { met: false, failed: true, condition: blockedObjective, reason: "Waiting for input" },
  ]) {
    await appendFile(transcript, `${JSON.stringify(record(randomUUID(), attachment))}\n`);
  }
  agent.runtimeInfo = { sessionId: "blocked-codex-thread" };
  agent.metadata["codex-goal.handoff"] = legacyHandoff;
  const { tools: [codexTool] } = await hooks.get("agent.open.before")({
    request: { provider: "codex", purpose: "interactive", background: false, tools: [] },
  }, hookContext);
  const action = { kind: "handoff" };
  assert.equal(codexTool.input.safeParse({ action }).success, true);
  const blocked = (await codexTool.execute({ action }, { agent, ...hookContext })).structuredContent.goal;
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.objective, blockedObjective);
  assert.equal(sent.length, commandsBeforeHandoff);

  handle.commands = async () => ({ commands: [] });
  agent.provider = "claude";
  agent.runtimeInfo = { sessionId };
  assert.deepEqual(await read(), { error: "claudeVersion" });
  agent.provider = "codex";
  agent.runtimeInfo = { sessionId: "codex-thread" };
  assert.deepEqual(await read(), { error: "sessionChanged" });
  assert.deepEqual((await read("codex")).goal, sourceGoal);
});
