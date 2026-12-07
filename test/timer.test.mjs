import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTypeScript } from "./load-typescript.mjs";

const goal = loadTypeScript(new URL("../shared/goal.ts", import.meta.url));
const timer = loadTypeScript(new URL("../server/timer.ts", import.meta.url), {
  modules: { "../shared/goal": goal },
});

const start = Date.parse("2026-01-01T12:00:00Z");
const at = (seconds) => start + seconds * 1000;
const snapshot = (threadId, goalState) => ({ threadId, goal: goalState, liveSeconds: null });
const goalState = (id, objective, status = "active", seconds = null) => ({ id, objective, status, seconds });

function step(current, { provider = "claude", thread = "claude-thread", goal: state, intent = "observe", turn = null, now, ...rest }) {
  return timer.syncTimer({
    timer: current, snapshot: snapshot(thread, state), provider, intent, turnStartedAt: turn, now, ...rest,
  });
}

test("turn time accumulates, pauses freeze it, and resumes continue it for every provider", () => {
  const active = goalState("goal-1", "Ship the release");
  let current = step(null, { goal: active, intent: "create", turn: at(0), now: at(0) });
  assert.equal(current.seconds, 0);
  assert.equal(timer.liveTimerSeconds(current, at(0), at(30)), 30);

  current = step(current, { goal: active, turn: at(0), now: at(40), turnEnded: true });
  assert.equal(current.seconds, 40);
  assert.equal(timer.liveTimerSeconds(current, null, at(100)), null);

  // Idle time between turns does not count.
  assert.equal(timer.liveTimerSeconds(current, at(100), at(110)), 50);
  current = step(current, { goal: { ...active, status: "paused" }, intent: "carry", turn: at(100), now: at(115) });
  assert.equal(current.seconds, 55);
  assert.equal(current.status, "paused");
  assert.equal(timer.liveTimerSeconds(current, at(100), at(200)), null);
  current = step(current, { goal: { ...active, status: "paused" }, turn: at(100), now: at(200), turnEnded: true });
  assert.equal(current.seconds, 55);

  // Claude and Antigravity resume with a new native ID; the edit still carries the time.
  const resumed = goalState("goal-2", active.objective);
  current = step(current, { goal: resumed, intent: "carry", previousGoalId: active.id, turn: at(300), now: at(310) });
  assert.equal(current.seconds, 55);
  assert.equal(timer.liveTimerSeconds(current, at(300), at(320)), 65);

  current = step(current, { goal: { ...resumed, status: "complete" }, turn: at(300), now: at(330) });
  assert.equal(current.seconds, 75);
  assert.equal(timer.liveTimerSeconds(current, at(300), at(400)), null);
});

test("a new Goal resets the time and a cleared Goal removes it", () => {
  const first = goalState("goal-1", "First");
  let current = step(null, { goal: first, intent: "create", now: at(0) });
  current = { ...current, seconds: 90 };
  assert.equal(step(current, { goal: goalState("goal-2", "First"), intent: "create", now: at(1) }).seconds, 0);
  assert.equal(step(current, { goal: goalState("goal-2", "Second"), now: at(1) }).seconds, 0);
  assert.equal(step(current, { goal: goalState("goal-2", "Revised"), intent: "carry", previousGoalId: "goal-1", now: at(1) }).seconds, 90);
  const complete = { ...current, status: "complete" };
  assert.equal(step(complete, { goal: goalState("goal-2", "Next"), intent: "carry", previousGoalId: "goal-1", now: at(1) }).seconds, 0);
  assert.equal(step(current, { goal: null, intent: "clear", now: at(1) }), null);
  assert.deepEqual(step(current, { goal: null, now: at(1) }), current);
});

test("provider switches keep the Goal time and skip the time before adoption", () => {
  const objective = "Finish the migration";
  let current = step(null, { goal: goalState("claude-goal", objective), intent: "create", turn: at(0), now: at(0) });
  current = step(current, { goal: goalState("claude-goal", objective), turn: at(0), now: at(120), turnEnded: true });
  assert.equal(current.seconds, 120);

  // A different provider without a Goal keeps the time and does not add its own turns.
  const idle = step(current, { provider: "copilot", thread: "copilot-thread", goal: null, turn: at(200), now: at(260), turnEnded: true });
  assert.deepEqual(idle, current);

  // Creating the same objective there adopts the time; a different objective does not.
  assert.equal(step(current, {
    provider: "copilot", thread: "copilot-thread", goal: goalState("plugin-goal", "Other work"), intent: "create", now: at(300),
  }).seconds, 0);
  current = step(current, {
    provider: "copilot", thread: "copilot-thread", goal: goalState("plugin-goal", objective), intent: "create",
    turn: at(280), now: at(300),
  });
  assert.equal(current.seconds, 120);
  assert.equal(timer.liveTimerSeconds(current, at(280), at(310)), 130);
  // A read that already followed the adopted Goal is not reset when the create confirms it.
  assert.equal(step(current, {
    provider: "copilot", thread: "copilot-thread", goal: goalState("plugin-goal", objective), intent: "create", now: at(305),
  }).seconds, 120);
  assert.equal(timer.commitTurn(current, "copilot", "copilot-thread", at(280), at(310)).seconds, 130);
  assert.equal(timer.commitTurn(current, "claude", "claude-thread", at(280), at(310)), current);

  // Codex continues from the carried time and adds its native timer.
  current = { ...current, seconds: 150, updatedAt: at(400) };
  const codexGoal = { ...goalState("codex-goal", objective, "paused", 0), updatedAtMs: at(410) };
  current = step(current, { provider: "codex", thread: "codex-thread", goal: codexGoal, intent: "handoff", now: at(410) });
  assert.equal(current.seconds, 150);
  assert.equal(current.nativeBase, 150);
  current = step(current, {
    provider: "codex", thread: "codex-thread", goal: { ...codexGoal, status: "active", seconds: 25, updatedAtMs: at(500) }, now: at(500),
  });
  assert.equal(current.seconds, 175);
  const shown = timer.applyTimer(
    { threadId: "codex-thread", goal: { ...codexGoal, seconds: 25 }, liveSeconds: 31 }, current, at(480), at(506),
  );
  assert.equal(shown.goal.seconds, 175);
  assert.equal(shown.liveSeconds, 181);
  assert.equal("updatedAtMs" in shown.goal, false);

  // Switching back leaves Codex's base behind and keeps counting turns.
  current = step(current, { goal: goalState("claude-goal-2", objective), intent: "create", turn: at(600), now: at(610) });
  assert.equal(current.seconds, 175);
  assert.equal(current.nativeBase, undefined);
  assert.equal(timer.liveTimerSeconds(current, at(600), at(620)), 185);
});

test("existing Codex Goals keep their native time and pending handoffs show it", () => {
  const codexGoal = { ...goalState("goal", "Run checks", "active", 200), updatedAtMs: at(-60) };
  const current = step(null, { provider: "codex", thread: "thread", goal: codexGoal, now: at(3) });
  assert.equal(current.seconds, 200);
  assert.equal(current.nativeBase, 0);
  const completed = step(null, { provider: "codex", thread: "thread", goal: { ...codexGoal, status: "complete" }, now: at(3) });
  assert.equal(
    step(completed, { provider: "claude", thread: "other", goal: goalState("new", "Run checks"), intent: "handoff", now: at(4) }).seconds,
    0,
  );
});
