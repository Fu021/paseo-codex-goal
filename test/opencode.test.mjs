import assert from "node:assert/strict";
import { test } from "node:test";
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
const opencode = loadTypeScript(new URL("../server/opencode.ts", import.meta.url), {
  modules: { "../shared/goal": goal },
  globals: { fetch: (...args) => globalThis.fetch(...args) },
});
const { default: contribute } = loadTypeScript(new URL("../index.server.ts", import.meta.url), {
  modules: {
    "./shared/goal": goal,
    "./shared/shortcuts": shortcuts,
    "./server/opencode": opencode,
    "./server/claude": {}, "./server/codex-handoff": {},
    "./server/store": {},
    "./server/antigravity": antigravity, "./server/plugin-goal": pluginGoal, "./server/timer": timer,
  },
});

test("OpenCode goal commands use the connected native session and guard stale changes", async (context) => {
  let current = null;
  let nextId = 0;
  const commands = [];
  context.mock.method(globalThis, "fetch", async (url, options) => {
    const { pathname } = new URL(url);
    assert.equal(options.headers.get("Authorization"), `Basic ${Buffer.from("opencode:test-password").toString("base64")}`);
    if (options.method === "GET") {
      assert.equal(pathname, "/api/session/session");
      return Response.json({ data: { id: "session" } });
    }
    const body = JSON.parse(options.body);
    if (pathname === "/api/rpc/opencode.goal/get") {
      assert.deepEqual(body, { input: { sessionID: "session" } });
      return Response.json({ output: current });
    }
    assert.equal(pathname, "/api/session/session/command");
    assert.equal(body.name, "goal");
    commands.push(body.text);
    if (body.text === "clear") current = null;
    else if (body.text === "pause") current = { ...current, status: "paused", reason: "Paused by the user" };
    else if (body.text === "resume") current = { ...current, status: "active", reason: undefined, rounds: 1 };
    else current = { id: `goal-${++nextId}`, objective: body.text.slice(1, -1), status: "active", rounds: 0 };
    return new Response(null, { status: 204 });
  });

  const agent = { provider: "opencode", runtimeInfo: { sessionId: "session" }, status: "running", metadata: {} };
  const handlers = new Map();
  let openSession;
  const stop = contribute({
    registerSettings() {},
    handle: (rpc, handler) => handlers.set(rpc.name, handler),
    addHook: (name, handler) => {
      if (name === "agent.open.before") openSession = handler;
      return () => {};
    },
  });
  context.after(stop);
  const paseo = {
    agents: { ref: () => ({
      refresh: async () => ({ agent }),
      commands: async () => ({ commands: [{ name: "goal", kind: "command" }] }),
      setMetadata: async (patch) => Object.assign(agent.metadata, patch),
      send: async () => { throw new Error("OpenCode goal commands must not be steered as prompts"); },
    }) },
    config: { get: async () => ({ config: { providers: { opencode: { env: {
      PASEO_OPENCODE_SERVER_URL: "http://127.0.0.1:1234",
      PASEO_OPENCODE_SERVER_PASSWORD: "test-password",
    } } } } }) },
  };
  const read = () => handlers.get(goal.readGoal.name)({ agentId: "agent", provider: "opencode" }, { paseo });
  const change = (snapshot, action) => handlers.get(goal.changeGoal.name)({
    agentId: "agent", provider: "opencode", threadId: snapshot.threadId, expected: snapshot.goal, action,
  }, { paseo });

  const empty = await read();
  assert.equal(empty.goal, null);
  const created = await change(empty, { kind: "set", objective: "First goal" });
  assert.deepEqual(created.goal, { id: "goal-1", objective: "First goal", status: "active", rounds: 0, seconds: 0 });
  const paused = await change(created, { kind: "pause" });
  assert.equal(paused.goal.id, created.goal.id);
  assert.equal(paused.goal.reason, "Paused by the user");
  assert.deepEqual(await change(created, { kind: "clear" }), { error: "goalChanged" });
  const resumed = await change(paused, { kind: "resume" });
  assert.equal(resumed.goal.rounds, 1);
  const replaced = await change(resumed, { kind: "set", objective: "Replacement" });
  assert.notEqual(replaced.goal.id, created.goal.id);
  assert.equal(replaced.goal.rounds, 0);
  const cleared = await change(replaced, { kind: "clear" });
  assert.equal(cleared.goal, null);
  assert.deepEqual(commands, ['"First goal"', "pause", "resume", '"Replacement"', "clear"]);

  const request = { provider: "opencode", purpose: "interactive", background: false, tools: [] };
  const fallback = await openSession({ request }, { paseo: {
    config: { get: async () => ({ config: { providers: { opencode: { env: { PASEO_OPENCODE_SERVER_URL: "" } } } } }) },
  } });
  assert.match(fallback.tools[0].description, /Paseo plugin Goal/);
  const { tools: [tool], appendSystemPrompt: [instructions] } = await openSession({ request }, { paseo });
  assert.equal(tool.name, "goal_manager");
  assert.doesNotMatch(`${tool.description} ${instructions}`, /Codex|update_goal/);
  assert.equal(tool.input.safeParse({ action: { kind: "append", objective: "Extra task" } }).success, false);
  const invoke = (action) => tool.execute({ action }, {
    agent: { id: "agent" }, paseo, signal: new AbortController().signal,
  });
  const chatGoal = (await invoke({ kind: "create", objective: "Chat goal" })).structuredContent.goal;
  assert.equal(chatGoal.objective, "Chat goal");
  assert.equal((await invoke({ kind: "read" })).structuredContent.goal.id, chatGoal.id);
  const task = { kind: "task", task: "Read the test report" };
  const report = (goalId) => invoke({ kind: "progress", goalId, progress: task });
  assert.match(instructions, /use progress alone/);
  const commandCount = commands.length;
  assert.deepEqual((await report(chatGoal.id)).structuredContent, { goal: chatGoal, progress: task });
  assert.equal(commands.length, commandCount);
  assert.deepEqual((await read()).progress, task);
  assert.equal((await invoke({ kind: "pause" })).structuredContent.goal.status, "paused");
  assert.equal((await read()).progress, null);
  assert.match((await report(chatGoal.id)).text, /progressStatus/);
  assert.equal((await invoke({ kind: "resume" })).structuredContent.goal.status, "active");
  const replacement = (await invoke({ kind: "set", objective: "Revised chat goal" })).structuredContent;
  assert.notEqual(replacement.goal.id, chatGoal.id);
  assert.equal(replacement.progress, null);
  assert.match((await report(chatGoal.id)).text, /goalChanged/);
  assert.equal((await invoke({ kind: "clear" })).structuredContent.goal, null);

  agent.provider = "codex";
  assert.deepEqual(await read(), { error: "sessionChanged" });
  assert.deepEqual(await invoke({ kind: "read" }), { isError: true, text: "Could not read the native Goal: sessionChanged." });
});

test("OpenCode rejects unsafe connection URLs and oversized objectives", async () => {
  assert.throws(() => opencode.openCodeConnection({ PASEO_OPENCODE_SERVER_URL: "http://user:pass@localhost" }));
  const connection = opencode.openCodeConnection({ PASEO_OPENCODE_SERVER_URL: "http://localhost:1234" });
  await assert.rejects(
    opencode.sendOpenCodeGoal(connection, "session", { kind: "set", objective: "a".repeat(4001) }, new AbortController().signal),
    (error) => error.code === "openCodeObjective",
  );
});
