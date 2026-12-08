import { defineAgentTool, type PluginHandlerContext, type PluginServerContext } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  changeGoal, estimateGoalSeconds, GoalError, goalHandoff, goalObjective, goalProgress, isClaudeGoalObjective,
  matchesExpectedGoal, readGoal, supportsCodexHandoff,
  type GoalAction, type GoalHandoff, type GoalProgress, type GoalProvider, type GoalSnapshot,
} from "./shared/goal";
import { shortcutSettings } from "./shared/shortcuts";
import { antigravityControl, antigravityControlKey, readAntigravityGoal, type AntigravityGoal } from "./server/antigravity";
import { claudePausedGoal, claudePauseKey, readClaudeGoal } from "./server/claude";
import { createStoppedCodexGoal } from "./server/codex-handoff";
import { openCodeConnection, readOpenCodeGoal, sendOpenCodeGoal } from "./server/opencode";
import { editPluginGoal, readPluginGoal, writePluginGoal } from "./server/plugin-goal";
import { readNativeGoal, sqliteHome } from "./server/store";
import {
  applyTimer, commitTurn, readTimer, sameTimer, syncTimer, timerMetadataKey, type GoalTimer, type TimerIntent,
} from "./server/timer";

type Paseo = PluginHandlerContext["paseo"];
type InspectedGoal = AntigravityGoal & { claudeClearedObjective?: string };
type GoalChangeBase = Pick<z.output<typeof changeGoal.input>, "threadId" | "expected" | "handoff">;
type GoalEdit = GoalAction | { kind: "create"; objective: string } | { kind: "append"; objective: string };
type Interrupt = { turnId: string; confirmationSignal: AbortSignal };
type NativeRequest = { threadId: string | null; turnId: string; error?: string };

const providerEnvironment = z.record(z.string(), z.string()).optional();
const progressMetadataKey = "codex-goal.progress";
const handoffMetadataKey = "codex-goal.handoff";
const storedHandoff = goalHandoff.extend({ commandId: z.string().optional() });
const goalToolName = "goal_manager";
const goalToolTitle = "Goal Manager";
const storedProgress = z.object({ threadId: z.string(), goalId: z.string(), progress: goalProgress });
const progressAction = z.object({
  kind: z.literal("progress"),
  goalId: z.string().min(1).describe("The current Goal ID returned by this tool."),
  progress: goalProgress,
});
const newGoalObjective = goalObjective.refine(
  (objective) => Array.from(objective).length <= 4000,
  "The goal cannot exceed 4000 characters.",
);
const goalMaintenance = [
  "Keep the objective as a concise brief for the remaining work. Preserve the overall outcome, user requirements, current blockers, and any completed results needed for the next steps. Remove finished steps, duplicate notes, and stale details.",
  "When the user changes the plan during an active Goal, read the saved objective and compare it with the new direction. If the change affects the deliverable, scope, constraints, or agreed approach for the remaining work, use set to rewrite the full objective before continuing. Retain requirements that still apply and remove superseded work. Once set is confirmed, report the new current task through progress using the returned Goal ID.",
  "If only the immediate step changes and the saved objective still describes the work, use progress alone. Use create only when starting a new Goal.",
  "Review the objective after a milestone or when new work arrives. If work remains and the brief needs updating, use set to save the full revised objective. Fold new work into that rewrite when the existing objective already needs trimming.",
  "If append is available, use it only for a small independent addition to an objective that is already concise and current.",
].join(" ");
const handoffInstructions = "If read offers an objective from a previous provider, create it in this session only if the user asks to bring it over.";
const codexHandoffInstructions = "If read offers a Claude Code or Antigravity handoff, use action kind handoff when the user asks to bring it over. It preserves the source state and requires an empty destination. Wait for the user's confirmation before adopting any handoff.";
const goalTrackingInstructions = [
  "Proactively use Goal Manager for multi-step work, ongoing follow-up, or tasks with acceptance conditions that need evidence across turns. Read first. Reuse an existing Goal. If no Goal or handoff exists, create a concise Goal with the outcome and acceptance conditions.",
  "When read offers a handoff, wait for the user to confirm it or request a fresh Goal. Keep the objective current as the plan changes. Check the Goal at milestones and verify the acceptance conditions before treating it as complete. Leave a paused Goal paused until the user asks to resume. For simple requests, Goal controls, or when all work must wait for user input, handle the immediate request.",
].join(" ");
const progressInstructions = [
  "For a tracked Goal, use the progress action with its current goalId and progress.kind task when you start or switch to a meaningful task. Keep it to one sentence in the user's language. Routine progress belongs in chat.",
  "When the Goal reports a blocked status, use progress.kind blocked to record the concrete reason and, only when the user can resolve it, the exact userAction. Progress only updates the panel note. It leaves the objective, status, and timer intact.",
  "After resuming, post the task you are taking up. Do not put secrets in progress notes.",
].join(" ");
const codexInstructions = [
  `Always use the Paseo tool ${goalToolName} for Goal reads, creation, objective edits, appends, pauses, resumptions, and clears in this session. If it is deferred, call tool_search for ${goalToolName}. Do not use get_goal or create_goal, or call update_goal to pause. If the Paseo tool is unavailable, report that the requested operation needs Paseo tool injection instead of switching to a built-in tool.`,
  `Call ${goalToolName} with action kind create for a new Goal, including the first Goal in a fresh session. This replaces an existing Goal and resets its timer. Use set to rewrite the current objective and keep its timer. Both set and append activate the Goal, so defer maintenance edits while a Goal should stay paused or blocked.`,
  goalMaintenance,
  codexHandoffInstructions,
  goalTrackingInstructions,
  progressInstructions,
  "Use the native update_goal tool only to report actual completion or mark a blocker under Codex's Goal rules.",
  `When the user says a missing prerequisite is now available, check the current Goal even if they don't mention it by name. If the Goal is blocked and you can now proceed, call ${goalToolName} with action kind resume before continuing the work. If the tool is deferred, look it up by name. Resume without waiting for a separate request. Leave a deliberately paused Goal paused until the user asks to continue.`,
].join(" ");
const claudeInstructions = [
  `Use the Paseo tool ${goalToolName} for this session's native Goal. If tool discovery is deferred, search for ${goalToolName}.`,
  `When the user asks to pause, call ${goalToolName} with {"action":{"kind":"pause"}} immediately. When asked to continue, use {"action":{"kind":"resume"}}. If earlier instructions say pause is unavailable, rediscover the tool and inspect its current input schema. Clear only when the user asks to remove the Goal.`,
  goalTrackingInstructions,
  goalMaintenance,
  progressInstructions,
  "Use read for the objective, state, and last change result. Use create for a new Goal, set for a replacement, and append for a small addition.",
  "Apply explicitly requested changes immediately. A change that sends a native command can replace the current chat turn. After the replacement is confirmed, use its new Goal ID to report progress in the resulting or next turn.",
  handoffInstructions,
].join(" ");
const openCodeInstructions = [
  `Use the Paseo tool ${goalToolName} for this session's native Goal. If tool discovery is deferred, search for ${goalToolName}.`,
  goalTrackingInstructions,
  goalMaintenance,
  progressInstructions,
  "Use read to check the objective, status, native round count, and any pause reason. Use create to set a new objective and set to replace the full objective. Both start a new Goal and reset the round count.",
  handoffInstructions,
  "Use pause or clear only when explicitly requested. Resume a manually paused Goal only when the user asks. Use resume to continue the same Goal with a fresh round budget. Report a change only after the tool confirms the native state.",
].join(" ");
const antigravityInstructions = [
  `Use ${goalToolName} to read the native Antigravity Goal or request a new /goal run. If tool discovery is deferred, search for ${goalToolName}.`,
  goalTrackingInstructions,
  goalMaintenance,
  progressInstructions,
  "Use create to start tracking eligible work or set to replace the objective as the plan changes. Only pause, resume, or clear when the user asks. Pause stops the run and saves its objective. Resume restarts that objective. A change that sends a native command may replace the current chat turn. After confirmation, report progress using the new Goal ID.",
  handoffInstructions,
].join(" ");
const pluginGoalInstructions = [
  `Use ${goalToolName} to track a Paseo plugin Goal in this conversation. If tool discovery is deferred, search for ${goalToolName}.`,
  goalTrackingInstructions,
  goalMaintenance,
  progressInstructions,
  "The plugin stores the objective and status. It does not automatically run, pause, or resume the agent.",
  "Use create for a new Goal. Use set to revise the full objective with the same ID, or append for a small addition. Both activate the Goal. Use complete after verifying the objective is achieved. Only pause, resume, or clear when the user asks.",
  handoffInstructions,
].join(" ");

async function openCodeEnvironment(paseo: Paseo) {
  const { config } = await paseo.config.get();
  return providerEnvironment.parse(config.providers.opencode?.env) ?? {};
}

function hasOpenCodeServer(env: Record<string, string>) {
  return Boolean((env.PASEO_OPENCODE_SERVER_URL ?? process.env.PASEO_OPENCODE_SERVER_URL)?.trim());
}

async function goalResult(run: () => Promise<GoalSnapshot>) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof GoalError) return { error: error.code };
    throw error;
  }
}

async function readAgent(paseo: Paseo, agentId: string, provider: GoalProvider) {
  const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
  if (!agent || agent.archivedAt || agent.providerUnavailable) {
    throw new GoalError("unavailable");
  }
  if (agent.provider !== provider) throw new GoalError("sessionChanged");
  return agent;
}

async function checkGoalCommand(paseo: Paseo, agentId: string, provider: GoalProvider) {
  const commands = await paseo.agents.ref(agentId).commands();
  if (commands.error) throw new GoalError(provider === "claude" ? "unavailable" : "unsupported");
  if (!commands.commands.some((command) => command.name === "goal" &&
    (provider === "claude" ? command.kind === "skill" || command.kind === "command" : command.kind === "command"))) {
    throw new GoalError(provider === "claude" ? "claudeVersion" : "unsupported");
  }
}

async function inspectGoal(
  paseo: Paseo, agentId: string, provider: GoalProvider, signal: AbortSignal,
  checkCapability = true,
): Promise<InspectedGoal> {
  if (provider === "claude" && checkCapability) {
    await readAgent(paseo, agentId, provider);
    await checkGoalCommand(paseo, agentId, provider);
  }
  const agent = await readAgent(paseo, agentId, provider);
  const threadId = agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId ?? null;
  const turnStartedAt = agent.status === "running" ? agent.activeTurn?.startedAt ?? null : null;
  const withProgress = (snapshot: InspectedGoal): InspectedGoal => {
    if (!snapshot.goal || !threadId) return snapshot;
    const key = nativeProgressKey(provider, threadId);
    const entry = storedProgress.safeParse(agent.metadata?.[key]).data;
    const progress = entry?.threadId === threadId && entry.goalId === snapshot.goal.id &&
      canReportProgress(snapshot.goal.status, entry.progress) ? entry.progress : null;
    return { ...snapshot, progress };
  };

  try {
    if (provider === "antigravity") {
      if (checkCapability) await checkGoalCommand(paseo, agentId, provider);
      return threadId ? withProgress(await readAntigravityGoal(paseo.agents.ref(agentId), threadId, signal)) :
        { threadId, goal: null, liveSeconds: null };
    }
    if (provider !== "codex" && provider !== "claude" && provider !== "opencode") return readPluginGoal(agent);
    if (provider === "opencode") {
      const env = await openCodeEnvironment(paseo);
      if (!hasOpenCodeServer(env)) return readPluginGoal(agent);
      const connection = openCodeConnection(env);
      if (!threadId) throw new GoalError("unavailable");
      const goal = await readOpenCodeGoal(connection, threadId, signal);
      return withProgress({ threadId, goal, liveSeconds: null });
    }
    const { config } = await paseo.config.get();
    const env = providerEnvironment.parse(config.providers[provider]?.env) ?? {};
    if (!threadId) return { threadId, goal: null, liveSeconds: null };
    if (provider === "claude") {
      const { goal, clearedObjective } = await readClaudeGoal(
        agent.cwd, env.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR, threadId, signal,
        claudePausedGoal.safeParse(agent.metadata?.[claudePauseKey(threadId)]).data,
      );
      return withProgress({ threadId, goal, liveSeconds: null, claudeClearedObjective: clearedObjective });
    }
    const home = await sqliteHome(env, agent.cwd);
    const goal = await readNativeGoal(home, threadId);
    const liveSeconds = goal?.status === "active" && turnStartedAt
      ? estimateGoalSeconds(goal.seconds, goal.updatedAtMs, turnStartedAt, Date.now())
      : null;
    return withProgress({ threadId, goal, liveSeconds });
  } catch (error) {
    if (error instanceof GoalError) throw error;
    signal.throwIfAborted();
    console.error("Could not read native goal state", error instanceof Error ? error.name : "UnknownError");
    throw new GoalError("read");
  }
}

async function applyOpenCodeEdit(
  paseo: Paseo, agentId: string, action: GoalAction, before: GoalSnapshot, signal: AbortSignal,
) {
  if (!before.threadId) throw new GoalError("unavailable");
  const { config } = await paseo.config.get();
  const connection = openCodeConnection(providerEnvironment.parse(config.providers.opencode?.env) ?? {});
  const agent = await readAgent(paseo, agentId, "opencode");
  const sessionId = agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId;
  if (sessionId !== before.threadId) throw new GoalError("sessionChanged");
  const goal = await readOpenCodeGoal(connection, sessionId, signal);
  if (!matchesExpectedGoal({ ...before, goal }, sessionId, before.goal)) throw new GoalError("goalChanged");
  try {
    await sendOpenCodeGoal(connection, sessionId, action, signal);
  } catch (error) {
    if (error instanceof GoalError) throw error;
    signal.throwIfAborted();
    throw new GoalError("unconfirmed");
  }

  for (const milliseconds of [0, 150, 300, 550]) {
    await delay(milliseconds, undefined, { signal });
    const after = await inspectGoal(paseo, agentId, "opencode", signal);
    if (after.threadId !== sessionId) throw new GoalError("sessionChanged");
    const applied = action.kind === "set"
      ? after.goal?.objective === action.objective && after.goal.id !== before.goal?.id
      : hasApplied(action, before, after);
    if (applied) return after;
  }
  throw new GoalError("unconfirmed");
}

function nativeProgressKey(provider: GoalProvider, threadId: string) {
  return provider === "codex" ? progressMetadataKey : `${progressMetadataKey}.${provider}.${threadId}`;
}

function canReportProgress(status: NonNullable<GoalSnapshot["goal"]>["status"], progress: GoalProgress) {
  return status === (progress.kind === "task" ? "active" : "blocked");
}

function hasApplied(action: GoalAction, before: GoalSnapshot, after: GoalSnapshot) {
  switch (action.kind) {
    case "set":
      return after.goal?.objective === action.objective && after.goal.status === "active";
    case "pause":
      return after.goal?.id === before.goal?.id && after.goal?.status === "paused";
    case "resume":
      return after.goal?.id === before.goal?.id && after.goal?.status === "active";
    case "clear":
      return after.goal === null;
  }
}

function claudeAction(edit: GoalEdit, before: GoalSnapshot): GoalAction {
  if (!("objective" in edit)) {
    const status = before.goal?.status;
    if (edit.kind === "resume" ? status !== "paused" :
      status !== "active" && (edit.kind !== "clear" || status !== "paused")) throw new GoalError("noGoal");
    return edit;
  }
  let objective = edit.objective;
  if (edit.kind === "append") {
    if (!before.goal) throw new GoalError("noGoal");
    objective = `${before.goal.objective.trimEnd()}\n\n${objective}`;
  }
  if (!isClaudeGoalObjective(objective)) throw new GoalError("claudeObjective");
  return { kind: "set", objective } as const;
}

async function sendGoalCommand(
  paseo: Paseo, agentId: string, action: GoalAction, before: GoalSnapshot, signal: AbortSignal,
  previousGoalId?: string,
  provider: "codex" | "claude" = "codex",
  interrupt?: Interrupt,
) {
  const args = action.kind === "set" ? action.objective : action.kind;
  if (provider === "claude") {
    const agent = await readAgent(paseo, agentId, provider);
    const sessionId = agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId ?? null;
    if (sessionId !== before.threadId) throw new GoalError("sessionChanged");
    if (interrupt ? agent.activeTurn?.turnId !== interrupt.turnId : agent.status === "running" || agent.activeTurn) {
      throw new GoalError("claudeTurnActive");
    }
  }
  signal.throwIfAborted();
  await paseo.agents.ref(agentId).send(`/goal ${args}`, { activeTurnBehavior: interrupt ? "interrupt" : "steer" });

  const confirmationSignal = interrupt?.confirmationSignal ?? signal;
  for (const milliseconds of [0, 150, 300, 550, 1000, 1500, 2000]) {
    await delay(milliseconds, undefined, { signal: confirmationSignal });
    const after = await inspectGoal(paseo, agentId, provider, confirmationSignal, false);
    if (before.threadId && after.threadId !== before.threadId) throw new GoalError("sessionChanged");
    let applied = hasApplied(action, before, after);
    if (provider === "claude" && action.kind === "set") {
      applied = after.goal?.objective === action.objective && after.goal.id !== before.goal?.id;
    }
    if (provider === "claude" && action.kind === "clear") {
      applied = before.goal !== null && after.claudeClearedObjective === before.goal.objective;
    }
    if (applied && (!previousGoalId || after.goal?.id !== previousGoalId)) return after;
  }
  throw new GoalError("unconfirmed");
}

async function applyClaudeAction(
  paseo: Paseo, agentId: string, action: GoalAction, before: GoalSnapshot, signal: AbortSignal,
  interrupt?: Interrupt,
) {
  if (action.kind !== "pause" && action.kind !== "resume" &&
    !(action.kind === "clear" && before.goal?.status === "paused")) {
    return sendGoalCommand(paseo, agentId, action, before, signal, undefined, "claude", interrupt);
  }
  if (!before.threadId || !before.goal) throw new GoalError("noGoal");
  const key = claudePauseKey(before.threadId);
  const agent = await readAgent(paseo, agentId, "claude");
  if ((agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId) !== before.threadId) {
    throw new GoalError("sessionChanged");
  }
  signal.throwIfAborted();
  const handle = paseo.agents.ref(agentId);
  if (action.kind === "resume") {
    return sendGoalCommand(
      paseo, agentId, { kind: "set", objective: before.goal.objective }, before, signal, undefined, "claude", interrupt,
    );
  }
  try {
    await handle.setMetadata({ [key]: action.kind === "pause" ? { ...before.goal, status: "paused" } : null });
  } catch {
    signal.throwIfAborted();
    throw new GoalError("goalWrite");
  }
  if (action.kind === "clear") return { ...before, goal: null };
  const after = await sendGoalCommand(
    paseo, agentId, { kind: "clear" }, before, signal, undefined, "claude", interrupt,
  );
  if (after.goal?.status !== "paused" || after.goal.id !== before.goal.id) throw new GoalError("unconfirmed");
  return after;
}

export default function contribute(server: PluginServerContext) {
  const pending = new Set<string>();
  const turnStarts = new Map<string, number>();
  const editing = (agentId: string) => {
    const request = nativeRequests.get(agentId);
    return pending.has(agentId) || Boolean(request && !request.error);
  };
  const nativeRequests = new Map<string, NativeRequest>();
  const lifetime = new AbortController();

  async function getHandoff(
    paseo: Paseo, agent: Awaited<ReturnType<typeof readAgent>>, provider: GoalProvider, threadId: string | null,
    signal: AbortSignal,
  ): Promise<GoalHandoff | undefined> {
    const stored = storedHandoff.safeParse(agent.metadata?.[handoffMetadataKey]).data;
    if (!stored || (stored.provider === provider && stored.threadId === threadId)) return;
    const { commandId, ...previous } = stored;
    if (provider === "codex" && previous.provider === "antigravity") {
      const control = antigravityControl.safeParse(agent.metadata?.[antigravityControlKey(previous.threadId)]).data;
      if (control && (commandId ? control.commandId === commandId : control.paused?.objective === previous.objective)) {
        if (!control.paused) return;
        if (commandId && !(await readAntigravityGoal(
          paseo.agents.ref(agent.id), previous.threadId, signal, commandId,
        )).goal) return;
        return { ...previous, objective: control.paused.objective, status: "paused" };
      }
      if (commandId) {
        const { goal } = await readAntigravityGoal(paseo.agents.ref(agent.id), previous.threadId, signal, commandId);
        return goal ? { ...previous, objective: goal.objective, status: "active" } : undefined;
      }
      if (previous.status === "paused") return;
      return { ...previous, status: "active" };
    }
    if (provider !== "codex" || previous.provider !== "claude") return previous;

    const { config } = await paseo.config.get();
    const env = providerEnvironment.parse(config.providers.claude?.env) ?? {};
    const { goal } = await readClaudeGoal(
      agent.cwd, env.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR, previous.threadId, signal,
      claudePausedGoal.safeParse(agent.metadata?.[claudePauseKey(previous.threadId)]).data,
    );
    if (goal && goal.status !== "complete") return { ...previous, objective: goal.objective, status: goal.status };
  }

  // A turn counts until its end hook commits it, so a pause confirmed after an interrupted turn keeps that time.
  function turnStart(agent: Awaited<ReturnType<typeof readAgent>>) {
    const started = agent.status === "running" ? Date.parse(agent.activeTurn?.startedAt ?? "") : NaN;
    return Number.isFinite(started) ? started : turnStarts.get(agent.id) ?? null;
  }

  async function saveTimer(
    paseo: Paseo, agent: Awaited<ReturnType<typeof readAgent>>, provider: GoalProvider, snapshot: GoalSnapshot,
    intent: TimerIntent, turnStartedAt: number | null, extra: { turnEnded?: boolean; previousGoalId?: string } = {},
  ) {
    const timer = readTimer(agent.metadata);
    // While an edit is in flight, its result decides which Goal the time follows.
    const next = intent === "observe" && editing(agent.id)
      ? extra.turnEnded ? commitTurn(timer, provider, snapshot.threadId, turnStartedAt, Date.now()) : timer
      : syncTimer({ timer, snapshot, provider, intent, turnStartedAt, now: Date.now(), ...extra });
    return writeTimer(paseo, agent.id, timer, next);
  }

  async function writeTimer(paseo: Paseo, agentId: string, timer: GoalTimer | null, next: GoalTimer | null) {
    if (!sameTimer(timer, next)) {
      try {
        await paseo.agents.ref(agentId).setMetadata({ [timerMetadataKey]: next });
      } catch (error) {
        console.warn("Could not save the Goal timer", error instanceof Error ? error.name : "UnknownError");
      }
    }
    return next;
  }

  async function rememberGoal(
    paseo: Paseo, agentId: string, provider: GoalProvider, { claudeClearedObjective, commandId, ...snapshot }: InspectedGoal,
    intent: TimerIntent = "observe", previousGoalId?: string, editTurnStartedAt: number | null = null,
  ): Promise<GoalSnapshot> {
    const agent = await readAgent(paseo, agentId, provider);
    const threadId = agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId ?? null;
    if (snapshot.threadId !== threadId) throw new GoalError("sessionChanged");
    // An edit that stops the turn still counts that turn up to the change.
    const turnStartedAt = turnStart(agent) ?? editTurnStartedAt;
    const timer = snapshot.unconfirmed && intent === "observe" ? readTimer(agent.metadata) :
      await saveTimer(paseo, agent, provider, snapshot, intent, turnStartedAt, { previousGoalId });
    const timed = applyTimer(snapshot, timer, turnStartedAt, Date.now());
    const previous = storedHandoff.safeParse(agent.metadata?.[handoffMetadataKey]).data;
    const { goal } = snapshot;
    if (!goal && previous && (previous.provider !== provider || previous.threadId !== threadId)) {
      const handoff = await getHandoff(paseo, agent, provider, threadId, lifetime.signal);
      if (!handoff) return timed;
      const seconds = timer && timer.objective === handoff.objective ? timer.seconds : undefined;
      return { ...timed, handoff: seconds === undefined ? handoff : { ...handoff, seconds } };
    }
    if (!threadId || (provider === "claude" && !goal && claudeClearedObjective === undefined)) return timed;
    const current = goal && goal.status !== "complete" ? {
      provider, threadId, objective: goal.objective, status: goal.status, ...(commandId ? { commandId } : {}),
    } : null;
    const unchanged = current
      ? previous?.provider === provider && previous.threadId === threadId &&
        previous.objective === current.objective && previous.status === current.status && previous.commandId === commandId
      : previous?.provider !== provider || previous.threadId !== threadId;
    if (!unchanged) {
      try {
        await paseo.agents.ref(agentId).setMetadata({ [handoffMetadataKey]: current });
      } catch (error) {
        console.warn("Could not save the Goal handoff", error instanceof Error ? error.name : "UnknownError");
      }
    }
    return timed;
  }

  async function readWithHandoff(paseo: Paseo, agentId: string, provider: GoalProvider, signal: AbortSignal) {
    const snapshot = await inspectGoal(paseo, agentId, provider, signal);
    const request = nativeRequests.get(agentId);
    if (request?.error && request.threadId === snapshot.threadId) snapshot.unconfirmed = true;
    return rememberGoal(paseo, agentId, provider, snapshot);
  }

  async function withPendingEdit<Result>(agentId: string, signal: AbortSignal, edit: () => Promise<Result>) {
    if (pending.has(agentId)) throw new GoalError("busy");
    pending.add(agentId);
    try {
      signal.throwIfAborted();
      return await edit();
    } finally {
      pending.delete(agentId);
    }
  }

  async function adoptGoal(
    paseo: Paseo, agentId: string, before: GoalSnapshot, signal: AbortSignal,
    expected?: GoalHandoff, editedObjective?: string,
  ) {
    if (before.goal) throw new GoalError("goalChanged");
    const agent = await readAgent(paseo, agentId, "codex");
    const source = await getHandoff(paseo, agent, "codex", before.threadId, signal);
    if (!source || !supportsCodexHandoff(source.provider)) throw new GoalError(expected ? "goalChanged" : "noGoal");
    if (expected && (source.provider !== expected.provider || source.threadId !== expected.threadId || source.objective !== expected.objective ||
      source.status !== expected.status)) throw new GoalError("goalChanged");
    const objective = newGoalObjective.safeParse(editedObjective ?? source.objective).data;
    if (!objective) throw new GoalError("objectiveLength");
    let threadId = before.threadId;
    if (source.status !== "active" && !threadId) {
      for (const milliseconds of [150, 350, 700, 1300, 2000]) {
        await delay(milliseconds, undefined, { signal });
        const current = await readAgent(paseo, agentId, "codex");
        threadId = current.runtimeInfo?.sessionId ?? current.persistence?.sessionId ?? null;
        if (threadId) break;
      }
    }
    const checkDestination = async () => {
      const current = await inspectGoal(paseo, agentId, "codex", signal);
      if (threadId && current.threadId !== threadId) throw new GoalError("sessionChanged");
      if (current.goal) throw new GoalError("goalChanged");
      return current;
    };
    if (source.status === "active") {
      const current = await checkDestination();
      return sendGoalCommand(paseo, agentId, { kind: "set", objective }, current, signal);
    }
    if ((source.status !== "paused" && source.status !== "blocked") || !threadId) {
      throw new GoalError("codexHandoff");
    }
    const { config } = await paseo.config.get();
    const runtime = config.providers.codex;
    const env = providerEnvironment.parse(runtime?.env) ?? {};
    try {
      await createStoppedCodexGoal({
        cwd: agent.cwd, env, command: runtime?.command, threadId, objective, status: source.status,
      }, signal, async () => { await checkDestination(); });
    } catch (error) {
      if (error instanceof GoalError) throw error;
      signal.throwIfAborted();
      throw new GoalError("codexHandoff");
    }
    const after = await inspectGoal(paseo, agentId, "codex", signal);
    if (after.threadId !== threadId) throw new GoalError("sessionChanged");
    if (after.goal?.status !== source.status || after.goal.objective !== objective) throw new GoalError("unconfirmed");
    return after;
  }

  async function applyGoalEdit(
    paseo: Paseo, agentId: string, edit: GoalEdit | { kind: "handoff" }, signal: AbortSignal, base?: GoalChangeBase,
    provider: GoalProvider = "codex", nativeOnly = false, request?: NativeRequest,
  ) {
    const currentRequest = nativeRequests.get(agentId);
    if (currentRequest && !currentRequest.error && currentRequest !== request) throw new GoalError("busy");
    if (!request) nativeRequests.delete(agentId);
    return withPendingEdit(agentId, signal, async () => {
      const editTurnStartedAt = turnStart(await readAgent(paseo, agentId, provider));
      if (provider === "codex" || provider === "claude") await checkGoalCommand(paseo, agentId, provider);
      const before = await inspectGoal(paseo, agentId, provider, signal, provider === "antigravity");
      if (request && before.threadId !== request.threadId) throw new GoalError("sessionChanged");
      if (base && !matchesExpectedGoal(before, base.threadId, base.expected)) throw new GoalError("goalChanged");
      const handoff = edit.kind === "handoff" ||
        (edit.kind === "set" && provider === "codex" && supportsCodexHandoff(base?.handoff?.provider));
      const intent: TimerIntent = handoff ? "handoff" : edit.kind === "create" || edit.kind === "clear" ? edit.kind : "carry";
      const remember = (after: InspectedGoal) => rememberGoal(
        paseo, agentId, provider, after, intent, before.goal?.id, editTurnStartedAt,
      );

      if (handoff) {
        if (provider !== "codex") throw new GoalError("unsupported");
        const after = await adoptGoal(
          paseo, agentId, before, signal, base?.handoff, edit.kind === "set" ? edit.objective : undefined,
        );
        return remember(after);
      }

      if (before.source === "plugin") {
        if (nativeOnly) throw new GoalError("sessionChanged");
        const after = await writePluginGoal(
          paseo.agents.ref(agentId), provider, before, editPluginGoal(before, edit), signal,
        );
        return remember(after);
      }

      if (provider === "antigravity") {
        const after = await applyAntigravityAction(paseo, agentId, edit, before, signal, request);
        return remember(after);
      }

      if (provider === "claude") {
        const action = claudeAction(edit, before);
        const agent = await readAgent(paseo, agentId, provider);
        const turnId = agent.activeTurn?.turnId;
        if (request && turnId && turnId !== request.turnId) throw new GoalError("claudeTurnActive");
        if (agent.status === "running" && !turnId) throw new GoalError("claudeTurnActive");
        const after = await applyClaudeAction(paseo, agentId, action, before, signal,
          turnId ? { turnId, confirmationSignal: lifetime.signal } : undefined);
        return remember(after);
      }

      if (provider === "opencode") {
        await checkGoalCommand(paseo, agentId, provider);
        if (edit.kind === "append") throw new GoalError("unsupported");
        const action = edit.kind === "create" ? { kind: "set" as const, objective: edit.objective } : edit;
        if (action.kind !== "set" && !before.goal) throw new GoalError("noGoal");
        return remember(await applyOpenCodeEdit(paseo, agentId, action, before, signal));
      }

      if (edit.kind === "create") {
        const action = { kind: "set", objective: edit.objective } as const;
        if (!before.goal) {
          return remember(await sendGoalCommand(paseo, agentId, action, before, signal));
        }

        signal.throwIfAborted();
        const cleared = await sendGoalCommand(paseo, agentId, { kind: "clear" }, before, lifetime.signal);
        const current = await inspectGoal(paseo, agentId, "codex", lifetime.signal);
        if (current.threadId !== cleared.threadId) throw new GoalError("sessionChanged");
        if (current.goal) throw new GoalError("goalChanged");
        if (before.progress) await clearProgress(paseo, agentId);
        return remember(await sendGoalCommand(
          paseo, agentId, action, current, lifetime.signal, before.goal.id,
        ));
      }

      let action: GoalAction;
      if (edit.kind === "set") {
        action = edit;
      } else {
        if (!before.goal) throw new GoalError("noGoal");
        action = edit.kind === "append"
          ? { kind: "set", objective: `${before.goal.objective.trimEnd()}\n\n${edit.objective}` }
          : edit;
      }

      const after = await sendGoalCommand(paseo, agentId, action, before, signal);
      const replacedTask = edit.kind === "set" && before.goal?.objective !== after.goal?.objective &&
        after.progress?.kind === "task";
      const endedProgress = before.progress && (!after.goal ||
        (before.progress.kind === "blocked" && after.goal.status === "active"));
      const clearedProgress = (replacedTask || endedProgress) && await clearProgress(paseo, agentId);
      return remember(clearedProgress ? { ...after, progress: null } : after);
    });
  }

  async function sendAntigravityGoal(
    paseo: Paseo, agentId: string, objective: string, before: AntigravityGoal, signal: AbortSignal, interrupt?: Interrupt,
  ) {
    if (!before.threadId) throw new GoalError("unavailable");
    if (Array.from(objective).length > 4000) throw new GoalError("objectiveLength");
    const agent = await readAgent(paseo, agentId, "antigravity");
    if ((agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId) !== before.threadId) {
      throw new GoalError("sessionChanged");
    }
    if (interrupt ? agent.activeTurn?.turnId !== interrupt.turnId : agent.status === "running" || agent.activeTurn) {
      throw new GoalError("antigravityTurnActive");
    }
    const handle = paseo.agents.ref(agentId);
    const messageId = randomUUID();
    signal.throwIfAborted();
    await handle.send(`/goal ${objective}`, { messageId, activeTurnBehavior: interrupt ? "interrupt" : "steer" });
    const confirmationSignal = interrupt?.confirmationSignal ?? signal;
    for (const milliseconds of [0, 150, 300, 550, 1000, 1500, 2000]) {
      await delay(milliseconds, undefined, { signal: confirmationSignal });
      const after = await readAntigravityGoal(handle, before.threadId, confirmationSignal);
      if (after.commandId === `acp:${messageId}`) {
        if (after.goal?.objective === objective) return after;
        if (after.unconfirmed) break;
      }
    }
    throw new GoalError("unconfirmed");
  }

  async function applyAntigravityAction(
    paseo: Paseo, agentId: string, edit: GoalEdit, before: AntigravityGoal, signal: AbortSignal, request?: NativeRequest,
  ) {
    const agent = await readAgent(paseo, agentId, "antigravity");
    if ((agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId) !== before.threadId) {
      throw new GoalError("sessionChanged");
    }
    const turnId = agent.activeTurn?.turnId;
    if (request && turnId && turnId !== request.turnId) throw new GoalError("antigravityTurnActive");
    const start = (objective: string) => sendAntigravityGoal(
      paseo, agentId, objective, before, signal, turnId ? { turnId, confirmationSignal: lifetime.signal } : undefined,
    );
    if (edit.kind === "create" || edit.kind === "set") return start(edit.objective);
    if (edit.kind === "append") {
      if (!before.goal) throw new GoalError("noGoal");
      return start(`${before.goal.objective.trimEnd()}\n\n${edit.objective}`);
    }
    if (edit.kind === "resume") {
      if (before.goal?.status !== "paused") throw new GoalError("noGoal");
      return start(before.goal.objective);
    }
    if (!before.threadId || !before.commandId || !before.goal ||
      (edit.kind === "pause" && before.goal.status !== "active")) throw new GoalError("noGoal");
    const handle = paseo.agents.ref(agentId);
    if (before.goal.status === "active" && turnId !== before.commandId) throw new GoalError("goalChanged");
    signal.throwIfAborted();
    const paused = edit.kind === "pause" ? { ...before.goal, status: "paused" } as const : null;
    try {
      await handle.setMetadata({ [antigravityControlKey(before.threadId)]: { commandId: before.commandId, paused } });
    } catch {
      throw new GoalError("goalWrite");
    }
    if (before.goal.status === "active") {
      const current = await readAgent(paseo, agentId, "antigravity");
      if ((current.runtimeInfo?.sessionId ?? current.persistence?.sessionId) !== before.threadId) {
        throw new GoalError("sessionChanged");
      }
      if (current.activeTurn?.turnId === before.commandId) await handle.reload();
    }
    const after = await inspectGoal(paseo, agentId, "antigravity", lifetime.signal, false);
    if (after.threadId !== before.threadId) throw new GoalError("sessionChanged");
    if (after.commandId !== before.commandId || after.goal?.status !== paused?.status) throw new GoalError("unconfirmed");
    return after;
  }

  async function applyTurnToolEdit(
    paseo: Paseo, agentId: string, provider: "claude" | "antigravity", action: GoalEdit, signal: AbortSignal,
  ) {
    try {
      return await withPendingEdit(agentId, signal, async () => {
        const current = nativeRequests.get(agentId);
        if (current && !current.error) throw new GoalError("busy");
        const agent = await readAgent(paseo, agentId, provider);
        const turnId = agent.activeTurn?.turnId;
        if (!turnId) throw new GoalError("unavailable");
        const before = await inspectGoal(paseo, agentId, provider, signal);
        const latest = await readAgent(paseo, agentId, provider);
        if ((latest.runtimeInfo?.sessionId ?? latest.persistence?.sessionId ?? null) !== before.threadId) {
          throw new GoalError("sessionChanged");
        }
        if (latest.activeTurn?.turnId !== turnId) {
          throw new GoalError(provider === "claude" ? "claudeTurnActive" : "antigravityTurnActive");
        }
        if (provider === "claude") claudeAction(action, before);
        else {
          if (action.kind === "resume" ? before.goal?.status !== "paused" :
            action.kind === "pause" ? before.goal?.status !== "active" :
            (action.kind === "append" || action.kind === "clear") && !before.goal) throw new GoalError("noGoal");
        }
        signal.throwIfAborted();
        const request: NativeRequest = { threadId: before.threadId, turnId };
        nativeRequests.set(agentId, request);
        const base = { threadId: before.threadId, expected: before.goal };
        void delay(350, undefined, { signal: lifetime.signal }).then(async () => {
          await applyGoalEdit(paseo, agentId, action, lifetime.signal, base, provider, true, request);
          if (nativeRequests.get(agentId) === request) nativeRequests.delete(agentId);
        }).catch((error: unknown) => {
          request.error = error instanceof GoalError ? error.code : "unconfirmed";
        });
        return {
          text: "Goal change accepted for immediate delivery. It may replace the current reply. Check the Goal panel or read again to confirm the result.",
          structuredContent: { goal: before.goal, change: { state: "accepted" } },
        };
      });
    } catch (error) {
      if (error instanceof GoalError) return { isError: true, text: `Could not ${action.kind} the native Goal: ${error.code}.` };
      throw error;
    }
  }

  async function clearProgress(paseo: Paseo, agentId: string) {
    try {
      await paseo.agents.ref(agentId).setMetadata({ [progressMetadataKey]: null });
      return true;
    } catch (error) {
      console.warn("Could not clear Codex Goal progress", error instanceof Error ? error.name : "UnknownError");
      return false;
    }
  }

  function reportProgress(
    paseo: Paseo, agentId: string, provider: GoalProvider, { goalId, progress }: z.output<typeof progressAction>,
    signal: AbortSignal, source: "native" | "plugin" = "native",
  ) {
    return withPendingEdit(agentId, signal, async () => {
      const request = nativeRequests.get(agentId);
      if (request && !request.error) throw new GoalError("busy");
      const before = await inspectGoal(paseo, agentId, provider, signal);
      if ((before.source === "plugin") !== (source === "plugin")) throw new GoalError("sessionChanged");
      if (before.unconfirmed) throw new GoalError("unconfirmed");
      if (!before.goal) throw new GoalError("noGoal");
      if (before.goal.id !== goalId) throw new GoalError("goalChanged");
      if (!canReportProgress(before.goal.status, progress)) throw new GoalError("progressStatus");
      const { threadId } = before;
      const agent = await readAgent(paseo, agentId, provider);
      if ((agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId ?? null) !== threadId) {
        throw new GoalError("sessionChanged");
      }
      const handle = paseo.agents.ref(agentId);
      const snapshot = { ...before, progress };
      if (source === "plugin") {
        await writePluginGoal(handle, provider, before, snapshot, signal);
      } else {
        if (!threadId) throw new GoalError("noGoal");
        signal.throwIfAborted();
        try {
          await handle.setMetadata({ [nativeProgressKey(provider, threadId)]: { threadId, goalId, progress } });
        } catch (error) {
          signal.throwIfAborted();
          console.warn("Could not write Goal progress", error instanceof Error ? error.name : "UnknownError");
          throw new GoalError("progressWrite");
        }
      }
      const turnStartedAt = turnStart(agent);
      const now = Date.now();
      const timer = syncTimer({ timer: readTimer(agent.metadata), snapshot, provider, intent: "observe", turnStartedAt, now });
      return applyTimer(snapshot, timer, turnStartedAt, now);
    });
  }

  async function toolResult(action: string, run: () => Promise<GoalSnapshot>, source = "native Goal", agentId?: string) {
    const result = await goalResult(run);
    if ("error" in result) return { isError: true, text: `Could not ${action} the ${source}: ${result.error}.` };
    const nativeRequest = agentId ? nativeRequests.get(agentId) : undefined;
    return { structuredContent: {
      goal: result.goal, progress: result.progress ?? null, ...(result.handoff ? { handoff: result.handoff } : {}),
      ...(result.source ? { source: result.source } : {}), ...(result.unconfirmed ? { unconfirmed: true } : {}),
      ...(nativeRequest?.threadId === result.threadId ? {
        change: nativeRequest.error ? { state: "failed", error: nativeRequest.error } : { state: "accepted" },
      } : {}),
    } };
  }

  const codexTool = defineAgentTool({
    name: goalToolName,
    title: goalToolTitle,
    description: [
      "Read and manage the native Goal for the current Paseo session. Use this tool for all Goal reads, creation, objective edits, appends, pauses, resumptions, and clears. In Codex, use update_goal only to record completion or a blocker. Do not use the built-in get_goal or create_goal.",
      goalTrackingInstructions,
      "Use read to check the current objective and state. If the Goal is blocked and the user supplies the missing information or otherwise resolves the blocker, verify that the work can proceed, call resume, and continue the existing Goal without waiting for a separate resume request.",
      "If the blocker remains, explain the concrete condition still needed. For a deliberately paused Goal, wait for the user's request to continue.",
      "Use create to start a new Goal when tracking is needed. If a Goal already exists, use create only when the user explicitly requests a new Goal or timer reset. It clears the existing Goal and its elapsed time.",
      "Use set to rewrite the current objective, including a blocked Goal, or set an objective if none exists. Both set and append preserve elapsed time and activate the Goal, so defer an edit that would reactivate a Goal that should stay paused or blocked.",
      goalMaintenance,
      progressInstructions,
      codexHandoffInstructions,
      "Use pause or clear only when the user explicitly asks. Report success only after the tool confirms the saved state.",
    ].join(" "),
    input: z.object({
      action: z.discriminatedUnion("kind", [
        z.object({
          kind: z.literal("create"),
          objective: newGoalObjective.describe("The new Goal's objective. This resets the timer."),
        }),
        z.object({
          kind: z.literal("set"),
          objective: goalObjective.describe("The full revised brief, including requirements and remaining work. Keeps the current timer."),
        }),
        z.object({
          kind: z.literal("append"),
          objective: z.string().trim().min(1).describe("A small independent addition to a concise, current objective."),
        }),
        progressAction,
        z.object({ kind: z.literal("read") }),
        z.object({ kind: z.literal("handoff") }),
        z.object({ kind: z.enum(["pause", "resume", "clear"]) }),
      ]),
    }),
    execute({ action }, { agent, paseo, signal }) {
      const editSignal = AbortSignal.any([signal, lifetime.signal]);
      return toolResult(action.kind, () => {
        if (action.kind === "read") return readWithHandoff(paseo, agent.id, "codex", editSignal);
        if (action.kind === "progress") return reportProgress(paseo, agent.id, "codex", action, editSignal);
        return applyGoalEdit(paseo, agent.id, action, editSignal);
      });
    },
  });

  const claudeTool = defineAgentTool({
    name: goalToolName,
    title: goalToolTitle,
    description: `Manage the native Goal for the current Paseo session. ${claudeInstructions}`,
    input: z.object({
      action: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("create"), objective: newGoalObjective }),
        z.object({ kind: z.literal("set"), objective: newGoalObjective }),
        z.object({ kind: z.literal("append"), objective: z.string().trim().min(1) }),
        z.object({ kind: z.literal("read") }),
        progressAction,
        z.object({ kind: z.enum(["pause", "resume", "clear"]) }),
      ]),
    }),
    execute({ action }, { agent: { id: agentId }, paseo, signal }) {
      const editSignal = AbortSignal.any([signal, lifetime.signal]);
      if (action.kind === "read") {
        return toolResult("read", () => readWithHandoff(paseo, agentId, "claude", editSignal), "native Goal", agentId);
      }
      if (action.kind === "progress") {
        return toolResult("progress", () => reportProgress(paseo, agentId, "claude", action, editSignal));
      }
      return applyTurnToolEdit(paseo, agentId, "claude", action, editSignal);
    },
  });

  const openCodeTool = defineAgentTool({
    name: goalToolName,
    title: goalToolTitle,
    description: `Read and manage the native Goal for the current Paseo session. ${openCodeInstructions}`,
    input: z.object({
      action: z.discriminatedUnion("kind", [
        z.object({ kind: z.enum(["create", "set"]), objective: newGoalObjective }),
        z.object({ kind: z.literal("read") }),
        progressAction,
        z.object({ kind: z.enum(["pause", "resume", "clear"]) }),
      ]),
    }),
    execute({ action }, { agent, paseo, signal }) {
      const editSignal = AbortSignal.any([signal, lifetime.signal]);
      return toolResult(action.kind, async () => {
        if (action.kind === "progress") return reportProgress(paseo, agent.id, "opencode", action, editSignal);
        if (action.kind !== "read") return applyGoalEdit(paseo, agent.id, action, editSignal, undefined, "opencode", true);
        const before = await inspectGoal(paseo, agent.id, "opencode", editSignal);
        if (before.source === "plugin") throw new GoalError("sessionChanged");
        return rememberGoal(paseo, agent.id, "opencode", before);
      });
    },
  });

  const antigravityTool = defineAgentTool({
    name: goalToolName,
    title: goalToolTitle,
    description: antigravityInstructions,
    input: z.object({
      action: z.discriminatedUnion("kind", [
        z.object({ kind: z.enum(["create", "set", "append"]), objective: newGoalObjective }),
        z.object({ kind: z.literal("read") }),
        progressAction,
        z.object({ kind: z.enum(["pause", "resume", "clear"]) }),
      ]),
    }),
    execute({ action }, { agent: { id: agentId }, paseo, signal }) {
      const editSignal = AbortSignal.any([signal, lifetime.signal]);
      if (action.kind === "read") {
        return toolResult("read", () => readWithHandoff(paseo, agentId, "antigravity", editSignal), "native Goal", agentId);
      }
      if (action.kind === "progress") {
        return toolResult("progress", () => reportProgress(paseo, agentId, "antigravity", action, editSignal));
      }
      return applyTurnToolEdit(paseo, agentId, "antigravity", action, editSignal);
    },
  });

  const pluginTool = defineAgentTool({
    name: goalToolName,
    title: goalToolTitle,
    description: pluginGoalInstructions,
    input: z.object({
      action: z.discriminatedUnion("kind", [
        z.object({ kind: z.enum(["create", "set", "append"]), objective: newGoalObjective }),
        z.object({ kind: z.literal("read") }),
        z.object({ kind: z.enum(["pause", "resume", "clear"]) }),
        z.object({ kind: z.literal("complete") }),
        progressAction,
      ]),
    }),
    execute({ action }, { agent, paseo, signal }) {
      const editSignal = AbortSignal.any([signal, lifetime.signal]);
      return toolResult(action.kind, async () => {
        if (action.kind === "progress") return reportProgress(paseo, agent.id, agent.provider, action, editSignal, "plugin");
        if (action.kind === "read") {
          const before = await inspectGoal(paseo, agent.id, agent.provider, editSignal);
          if (before.source !== "plugin") throw new GoalError("sessionChanged");
          return rememberGoal(paseo, agent.id, agent.provider, before);
        }
        return withPendingEdit(agent.id, editSignal, async () => {
          const before = await inspectGoal(paseo, agent.id, agent.provider, editSignal);
          if (before.source !== "plugin") throw new GoalError("sessionChanged");
          const next = editPluginGoal(before, action);
          const after = await writePluginGoal(paseo.agents.ref(agent.id), agent.provider, before, next, editSignal);
          const intent: TimerIntent = action.kind === "create" || action.kind === "clear" ? action.kind : "carry";
          return rememberGoal(paseo, agent.id, agent.provider, after, intent, before.goal?.id);
        });
      }, "Paseo plugin Goal");
    },
  });

  const toolsByProvider = {
    codex: { tool: codexTool, instructions: codexInstructions },
    claude: { tool: claudeTool, instructions: claudeInstructions },
    opencode: { tool: openCodeTool, instructions: openCodeInstructions },
    antigravity: { tool: antigravityTool, instructions: antigravityInstructions },
  };

  server.registerSettings(shortcutSettings);
  server.handle(readGoal, ({ agentId, provider = "codex" }, { paseo }) =>
    goalResult(() => readWithHandoff(paseo, agentId, provider, lifetime.signal)),
  );
  server.handle(changeGoal, ({ agentId, provider = "codex", threadId, expected, handoff, action }, { paseo }) =>
    goalResult(() => applyGoalEdit(
      paseo, agentId, action, lifetime.signal, { threadId, expected, handoff }, provider,
    )),
  );
  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, context) => {
    if (request.background || request.purpose === "history") return;
    const { provider } = request;
    const contribution = provider === "codex" || provider === "claude" || provider === "antigravity" ||
      (provider === "opencode" && hasOpenCodeServer(await openCodeEnvironment(context.paseo)))
      ? toolsByProvider[provider]
      : { tool: pluginTool, instructions: pluginGoalInstructions };
    return {
      ...request,
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), contribution.instructions],
      tools: [...request.tools, contribution.tool],
    };
  });
  const removeTurnStart = server.addHook("agent.turn.before", async ({ agent }) => {
    turnStarts.set(agent.id, Date.now());
  });
  const removeTurnEnd = server.addHook("agent.turn.after", async ({ agent: { id, provider, metadata } }, { paseo }) => {
    const startedAt = turnStarts.get(id) ?? null;
    turnStarts.delete(id);
    if (!readTimer(metadata)) return;
    try {
      const snapshot = await inspectGoal(paseo, id, provider, lifetime.signal, false);
      const agent = await readAgent(paseo, id, provider);
      if ((agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId ?? null) !== snapshot.threadId) return;
      if (snapshot.unconfirmed) return;
      await saveTimer(paseo, agent, provider, snapshot, "observe", startedAt, { turnEnded: true });
    } catch (error) {
      if (!(error instanceof GoalError)) {
        console.warn("Could not update the Goal timer", error instanceof Error ? error.name : "UnknownError");
      }
    }
  });
  const removeClose = server.addHook("agent.close.after", async ({ agent }) => {
    turnStarts.delete(agent.id);
  });
  return () => {
    lifetime.abort();
    nativeRequests.clear();
    turnStarts.clear();
    removeOpenHook();
    removeTurnStart();
    removeTurnEnd();
    removeClose();
  };
}
