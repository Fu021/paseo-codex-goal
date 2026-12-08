import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { loadTypeScript } from "./load-typescript.mjs";

const goal = loadTypeScript(new URL("../shared/goal.ts", import.meta.url));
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
const { default: contribute } = loadTypeScript(new URL("../index.server.ts", import.meta.url), {
  modules: {
    "./shared/goal": goal, "./shared/shortcuts": shortcuts,
    "./server/antigravity": antigravity, "./server/plugin-goal": pluginGoal, "./server/timer": timer,
    "./server/claude": {}, "./server/opencode": {}, "./server/codex-handoff": {},
    "./server/store": { sqliteHome: async () => "", readNativeGoal: async () => null },
  },
});
const signal = new AbortController().signal;

function setup(context, provider) {
  const agent = {
    id: "agent", provider, status: "idle", metadata: {},
    runtimeInfo: { sessionId: "session-a" },
  };
  const entries = [];
  const sent = [];
  let segment = 0;
  let pageError = null;
  let finishImmediately = true;
  function idle() {
    agent.status = "idle";
    delete agent.activeTurn;
  }
  const handle = {
    async refresh() { return { agent }; },
    async commands() { return { commands: [{ name: "goal", kind: "command" }] }; },
    async setMetadata(patch) { Object.assign(agent.metadata, patch); },
    async reload() { idle(); },
    async send(text, { messageId, activeTurnBehavior }) {
      if (agent.activeTurn) assert.equal(activeTurnBehavior, "interrupt");
      sent.push(text);
      const turnId = `acp:${messageId}`;
      entries.push({ provider, turnId, seqStart: entries.length + 1, item: { type: "user_message", text } });
      if (!finishImmediately) {
        agent.status = "running";
        agent.activeTurn = { turnId };
        return;
      }
      idle();
      entries.push({
        provider, turnId, seqStart: entries.length + 1,
        item: { type: "assistant_message", text: "Done. <!-- GOAL_COMPLETE -->" },
      });
    },
    timeline: {
      async refetch() {
        return { epoch: "epoch", activeSegmentStartSeq: segment, entries, hasOlder: false, error: pageError };
      },
    },
  };
  const paseo = {
    agents: { ref: () => handle },
    config: { get: async () => ({ config: { providers: {} } }) },
  };
  const hooks = new Map();
  const handlers = new Map();
  const stop = contribute({
    registerSettings() {},
    handle: (contract, handler) => handlers.set(contract.name, handler),
    addHook: (name, handler) => { hooks.set(name, handler); return () => {}; },
  });
  context.after(stop);
  const open = (request = {}) => hooks.get("agent.open.before")({
    request: { provider, background: false, purpose: "interactive", tools: [], ...request },
  }, { paseo, signal });
  const read = () => handlers.get(goal.readGoal.name)({ provider: agent.provider, agentId: agent.id }, { paseo });
  const change = (base, action) => handlers.get(goal.changeGoal.name)({
    provider: agent.provider, agentId: agent.id, threadId: base.threadId, expected: base.goal, handoff: base.handoff, action,
  }, { paseo });
  const invokeRaw = async (action) => {
    const { tools: [tool] } = await open();
    assert.equal(tool.input.safeParse({ action }).success, true);
    return tool.execute({ action }, { agent, paseo, signal });
  };
  const invoke = async (action) => {
    const result = await invokeRaw(action);
    if (result.structuredContent?.change?.state !== "accepted" || action.kind === "read") return result;
    for (let attempt = 0; attempt < 50; attempt++) {
      await delay(30);
      const state = await invokeRaw({ kind: "read" });
      if (state.structuredContent?.change?.state !== "accepted") return state;
    }
    assert.fail("Antigravity Goal request did not settle");
  };
  return { agent, entries, sent, handle, paseo, hooks, open, read, change, invoke, invokeRaw,
    setFinishImmediately(value) { finishImmediately = value; },
    setSegment(value) { segment = value; }, setPageError(value) { pageError = value; } };
}

test("plugin goals are isolated by provider and session, persist, and guard concurrent changes", async (context) => {
  const env = setup(context, "copilot");
  assert.equal(await env.open({ background: true }), undefined);
  assert.equal(await env.open({ purpose: "history" }), undefined);
  const { tools: [tool] } = await env.open();
  assert.match(tool.description, /Paseo plugin Goal/);
  const empty = await env.read();
  assert.equal(empty.source, "plugin");
  const created = (await env.invoke({ kind: "create", objective: "First task" })).structuredContent;
  assert.equal(created.source, "plugin");
  assert.equal(created.goal.objective, "First task");
  assert.equal(created.goal.seconds, 0);
  const edited = (await env.invoke({ kind: "append", objective: "Second task" })).structuredContent;
  assert.equal(edited.goal.id, created.goal.id);
  assert.equal(edited.goal.objective, "First task\n\nSecond task");
  const progress = (await env.invoke({
    kind: "progress", goalId: created.goal.id, progress: { kind: "task", task: "Testing" },
  })).structuredContent;
  assert.equal(progress.progress.task, "Testing");
  const writeStarted = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  const write = env.handle.setMetadata;
  env.handle.setMetadata = async (patch) => {
    writeStarted.resolve();
    await releaseWrite.promise;
    await write(patch);
  };
  const pending = env.invoke({ kind: "set", objective: "Concurrent test" });
  await writeStarted.promise;
  try {
    assert.match((await env.invoke({ kind: "clear" })).text, /busy/);
  } finally {
    releaseWrite.resolve();
  }
  assert.equal((await pending).structuredContent.goal.id, created.goal.id);
  env.handle.setMetadata = write;
  assert.equal((await env.invoke({ kind: "pause" })).structuredContent.goal.status, "paused");
  assert.equal((await env.invoke({ kind: "resume" })).structuredContent.goal.status, "active");
  assert.equal((await env.invoke({ kind: "complete" })).structuredContent.goal.status, "complete");
  assert.deepEqual(await env.change(empty, { kind: "set", objective: "Stale" }), { error: "goalChanged" });
  env.agent.runtimeInfo.sessionId = "session-b";
  assert.equal((await env.read()).goal, null);
  env.agent.runtimeInfo.sessionId = "session-a";
  assert.equal((await env.read()).goal.status, "complete");
  env.agent.provider = "pi";
  const pi = pluginGoal.readPluginGoal(env.agent);
  assert.equal(pi.goal, null);
  env.agent.provider = "copilot";
  assert.equal((await env.invoke({ kind: "clear" })).structuredContent.goal, null);
});

test("Antigravity reads only its segment and reports interrupted or unconfirmed runs", async (context) => {
  const env = setup(context, "antigravity");
  const entry = (turnId, seqStart, item) => ({ provider: "antigravity", turnId, seqStart, item });
  env.entries.push(
    entry("acp:old", 1, { type: "user_message", text: "/goal Old" }),
    entry("acp:old", 2, { type: "assistant_message", text: "Done <!-- GOAL_COMPLETE -->" }),
    entry("acp:current", 3, { type: "tool_call", agentMessage: { text: "/goal Current" } }),
    entry("acp:current", 4, { type: "assistant_message", text: "Working" }),
  );
  env.setSegment(3);
  env.agent.activeTurn = { turnId: "acp:current" };
  env.agent.status = "running";
  assert.equal((await env.read()).goal.status, "active");
  delete env.agent.activeTurn;
  env.agent.status = "idle";
  const unconfirmed = await env.read();
  assert.equal(unconfirmed.goal, null);
  assert.equal(unconfirmed.unconfirmed, true);
  env.entries.push(entry("acp:current", 5, { type: "assistant_message", text: "Done. <!-- GOAL_COMPLETE -->" }));
  assert.equal((await env.read()).goal.status, "complete");
  env.setSegment(6);
  assert.equal((await env.read()).goal, null);
  env.setPageError("offline");
  assert.deepEqual(await env.read(), { error: "read" });
});

test("Antigravity applies changes immediately, pauses and restores the same objective", async (context) => {
  const env = setup(context, "antigravity");
  env.agent.status = "running";
  env.agent.activeTurn = { turnId: "turn-a" };
  env.setFinishImmediately(false);
  const running = (await env.invoke({ kind: "create", objective: "Run test" })).structuredContent.goal;
  assert.equal(running.status, "active");
  assert.deepEqual(env.sent, ["/goal Run test"]);
  const task = { kind: "task", task: "Run the first test group" };
  const report = (goalId) => env.invoke({ kind: "progress", goalId, progress: task });
  const activeTurn = env.agent.activeTurn;
  assert.deepEqual((await report(running.id)).structuredContent, { goal: running, progress: task });
  assert.deepEqual((await env.read()).progress, task);
  assert.equal(env.agent.activeTurn, activeTurn);
  assert.deepEqual(env.sent, ["/goal Run test"]);
  const paused = await env.change(await env.read(), { kind: "pause" });
  assert.deepEqual(paused.goal, { ...running, status: "paused" });
  assert.equal(paused.progress, null);
  assert.match((await report(running.id)).text, /progressStatus/);
  assert.equal(env.agent.activeTurn, undefined);
  assert.equal((await env.read()).goal.status, "paused");

  env.agent.status = "running";
  env.agent.activeTurn = { turnId: "ordinary-chat" };
  env.setFinishImmediately(true);
  const completed = (await env.invoke({ kind: "resume" })).structuredContent.goal;
  assert.equal(completed.status, "complete");
  assert.equal(completed.objective, "Run test");
  assert.notEqual(completed.id, running.id);
  assert.equal((await env.read()).progress, null);
  assert.deepEqual(env.sent, ["/goal Run test", "/goal Run test"]);
  assert.deepEqual(await env.change(paused, { kind: "clear" }), { error: "goalChanged" });
  assert.equal((await env.change(await env.read(), { kind: "clear" })).goal, null);
  assert.equal((await env.read()).goal, null);

  env.agent.status = "running";
  env.agent.activeTurn = { turnId: "request-turn" };
  assert.equal((await env.invokeRaw({ kind: "create", objective: "Do not interrupt the next turn" }))
    .structuredContent.change.state, "accepted");
  assert.match((await report(running.id)).text, /busy/);
  env.agent.activeTurn = { turnId: "newer-turn" };
  await delay(450);
  assert.equal((await env.invokeRaw({ kind: "read" })).structuredContent.change.error, "antigravityTurnActive");

  const commands = env.handle.commands;
  env.agent.status = "running";
  env.agent.activeTurn = { turnId: "old" };
  env.handle.commands = async () => {
    env.agent.activeTurn = { turnId: "new" };
    return commands();
  };
  assert.match((await env.invoke({ kind: "set", objective: "Stale request" })).text, /antigravityTurnActive/);
  env.agent.runtimeInfo.sessionId = "session-b";
  env.setSegment(env.entries.length + 1);
  assert.equal((await env.read()).goal, null);
  assert.equal(env.sent.length, 2);
});

test("Codex handoff checks the source Antigravity command and saved pause", async (context) => {
  const env = setup(context, "antigravity");
  env.setFinishImmediately(false);
  const active = await env.change(await env.read(), { kind: "set", objective: "Verify the next milestone" });
  const paused = await env.change(active, { kind: "pause" });
  assert.equal(paused.goal.status, "paused");

  env.agent.provider = "codex";
  env.agent.runtimeInfo.sessionId = "codex-thread";
  env.setSegment(env.entries.length + 1);
  const preview = await env.read();
  assert.deepEqual(preview.handoff, {
    provider: "antigravity", threadId: "session-a", objective: paused.goal.objective, status: "paused", seconds: 0,
  });
  const stored = env.agent.metadata["codex-goal.handoff"];
  delete env.agent.metadata[antigravity.antigravityControlKey(stored.threadId)];
  assert.equal((await env.read()).handoff.status, "active");
  assert.deepEqual(await env.change(preview, { kind: "set", objective: paused.goal.objective }), { error: "goalChanged" });

  env.agent.metadata[antigravity.antigravityControlKey(stored.threadId)] = {
    commandId: active.goal.id, paused: paused.goal,
  };
  env.entries.push({
    provider: "antigravity", turnId: active.goal.id, seqStart: env.entries.length + 1,
    item: { type: "assistant_message", text: "Verified. <!-- GOAL_COMPLETE -->" },
  });
  assert.equal((await env.read()).handoff, undefined);
});

test("plugin Goals count turn time, freeze while paused, and keep it after a provider switch", async (context) => {
  const env = setup(context, "copilot");
  let now = Date.parse("2026-01-01T12:00:00Z");
  context.mock.method(Date, "now", () => now);
  const turn = async (seconds) => {
    await env.hooks.get("agent.turn.before")({ agent: env.agent, turnId: "turn" }, { paseo: env.paseo, signal });
    env.agent.status = "running";
    env.agent.activeTurn = { turnId: "turn", startedAt: new Date(now).toISOString() };
    now += seconds * 1000;
    const live = await env.read();
    env.agent.status = "idle";
    delete env.agent.activeTurn;
    await env.hooks.get("agent.turn.after")({
      agent: env.agent, turnId: "turn", outcome: { kind: "completed" },
    }, { paseo: env.paseo, signal });
    return live;
  };

  const created = (await env.invoke({ kind: "create", objective: "Ship it" })).structuredContent;
  assert.equal(created.goal.seconds, 0);
  assert.equal((await turn(30)).liveSeconds, 30);
  now += 600_000;
  const idle = await env.read();
  assert.equal(idle.goal.seconds, 30);
  assert.equal(idle.liveSeconds, null);

  const paused = await env.change(idle, { kind: "pause" });
  assert.equal(paused.goal.status, "paused");
  assert.equal((await turn(40)).liveSeconds, null);
  assert.equal((await env.read()).goal.seconds, 30);
  const resumed = await env.change(await env.read(), { kind: "resume" });
  assert.equal(resumed.goal.seconds, 30);
  assert.equal((await turn(15)).liveSeconds, 45);

  env.agent.provider = "pi";
  env.agent.runtimeInfo.sessionId = "pi-session";
  const switched = await env.read();
  assert.equal(switched.goal, null);
  assert.deepEqual(switched.handoff, {
    provider: "copilot", threadId: "session-a", objective: "Ship it", status: "active", seconds: 45,
  });
  await turn(20);
  const adopted = (await env.invoke({ kind: "create", objective: "Ship it" })).structuredContent;
  assert.equal(adopted.goal.seconds, 45);
  assert.equal((await turn(5)).liveSeconds, 50);
  const fresh = (await env.invoke({ kind: "create", objective: "Ship it" })).structuredContent;
  assert.equal(fresh.goal.seconds, 0);
});
