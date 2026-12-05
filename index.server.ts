import { defineAgentTool, type PluginHandlerContext, type PluginServerContext } from "@getpaseo/plugin/server";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  changeGoal, estimateGoalSeconds, GoalError, goalHandoff, goalObjective, goalProgress, isClaudeGoalObjective,
  matchesExpectedGoal, readGoal,
  type GoalAction, type GoalProgress, type GoalProvider, type GoalSnapshot,
} from "./shared/goal";
import { shortcutSettings } from "./shared/shortcuts";
import { readClaudeGoal } from "./server/claude";
import { openCodeConnection, readOpenCodeGoal, sendOpenCodeGoal } from "./server/opencode";
import { readNativeGoal, sqliteHome } from "./server/store";

type Paseo = PluginHandlerContext["paseo"];
type InspectedGoal = GoalSnapshot & { claudeClearedObjective?: string };
type GoalChangeBase = Pick<z.output<typeof changeGoal.input>, "threadId" | "expected">;
type GoalEdit = GoalAction | { kind: "create"; objective: string } | { kind: "append"; objective: string };
type ClaudeEdit = Extract<GoalEdit, { kind: "create" | "append" | "set" }> | { kind: "clear" };
type ClaudeChange = {
  threadId: string;
  turnId: string;
  delivery: AbortController;
  before: GoalSnapshot;
  action: Extract<GoalAction, { kind: "set" }> | { kind: "clear" };
  state: "queued" | "applying" | "applied" | "failed";
  error?: string;
};

const providerEnvironment = z.record(z.string(), z.string()).optional();
const progressMetadataKey = "codex-goal.progress";
const handoffMetadataKey = "codex-goal.handoff";
const goalToolName = "goal_manager";
const goalToolTitle = "Goal Manager";
const storedProgress = z.object({ threadId: z.string(), goalId: z.string(), progress: goalProgress });
const newGoalObjective = goalObjective.refine(
  (objective) => Array.from(objective).length <= 4000,
  "The goal cannot exceed 4000 characters.",
);
const goalMaintenance = [
  "Keep the objective as a concise brief for the remaining work. Preserve the overall outcome, user requirements, current blockers, and any completed results needed for the next steps. Remove finished steps, duplicate notes, and stale details.",
  "When the user changes the plan during an active Goal, read the saved objective and compare it with the new direction. If the change affects the deliverable, scope, constraints, or agreed approach for the remaining work, use set to rewrite the full objective before continuing. Retain requirements that still apply and remove superseded work. Once set is confirmed, report the new current task through progress using the returned Goal ID.",
  "If only the immediate step changes and the saved objective still describes the work, use progress alone. Keep the same Goal and timer for a change of plan. Use create only when the user asks for a separate new Goal or a timer reset.",
  "Review the objective after a milestone or when new work arrives. If work remains and the brief needs updating, use set to save the full revised objective. Fold new work into that rewrite when the existing objective already needs trimming.",
  "Use append only for a small independent addition to an objective that is already concise and current. Keep routine progress in the chat.",
].join(" ");
const handoffInstructions = "If read offers an objective from a previous provider, create it in this session only if the user asks to bring it over.";
const progressInstructions = [
  "For a tracked Goal, use the progress action with its current goalId and progress.kind task when you start or switch to a meaningful task. Keep it to one sentence in the user's language. Routine progress belongs in chat.",
  "Once the native Goal is blocked, use progress.kind blocked to record the concrete reason and, only when the user can resolve it, the exact userAction. Use this action to refresh the panel note if the blocker changes. It never changes the Goal, its state, or its timer.",
  "After resuming, post the task you are taking up. Do not put secrets in progress notes.",
].join(" ");
const codexInstructions = [
  `Always use the Paseo tool ${goalToolName} for Goal reads, creation, objective edits, appends, pauses, resumptions, and clears in this session. If it is deferred, call tool_search for ${goalToolName}. Do not use get_goal or create_goal, or call update_goal to pause. If the Paseo tool is unavailable, report that the requested operation needs Paseo tool injection instead of switching to a built-in tool.`,
  `Call ${goalToolName} with action kind create for a new Goal, including the first Goal in a fresh session. This replaces an existing Goal and resets its timer. Use set to rewrite the current objective and keep its timer. Both set and append activate the Goal, so defer maintenance edits while a Goal should stay paused or blocked.`,
  goalMaintenance,
  handoffInstructions,
  progressInstructions,
  "Use the native update_goal tool only to report actual completion or mark a blocker under Codex's Goal rules.",
  "Proactively use a Goal for complex work or a growing task queue when the user has requested ongoing tracking.",
  `When the user says a missing prerequisite is now available, check the current Goal even if they don't mention it by name. If the Goal is blocked and you can now proceed, call ${goalToolName} with action kind resume before continuing the work. If the tool is deferred, look it up by name. Resume without waiting for a separate request. Leave a deliberately paused Goal paused until the user asks to continue.`,
].join(" ");
const claudeInstructions = [
  `Use the Paseo tool ${goalToolName} for this session's native Goal. If tool discovery is deferred, search for ${goalToolName}.`,
  "Use read for the objective, state, and last change result. Use create for a new Goal, set for a replacement, append for a small addition, and clear to remove an active Goal. Creating, replacing, or appending starts a new native Goal.",
  "An active Claude Goal can prevent the turn from ending. Changing or clearing it interrupts the turn and sends the native command immediately. Only request a change to an active Goal when the user explicitly asks. Tell the user that the turn may end before you can reply, and call the tool once. Do not retry, run a shell command, or invoke a skill.",
  "When there is no active Goal, a queued change is eligible for delivery after the turn completes successfully. Tell the user it is queued, then finish the reply. Do not wait within the turn. Confirm the outcome with a later read.",
  handoffInstructions,
  "Claude Code has no pause or resume action in this tool.",
].join(" ");
const openCodeInstructions = [
  `Use the Paseo tool ${goalToolName} for this session's native Goal. If tool discovery is deferred, search for ${goalToolName}.`,
  "Use read to check the objective, status, native round count, and any pause reason. Use create to set a new objective and set to replace the full objective. Both start a new Goal and reset the round count.",
  handoffInstructions,
  "Use pause or clear only when explicitly requested. Resume a manually paused Goal only when the user asks. Use resume to continue the same Goal with a fresh round budget. Report a change only after the tool confirms the native state.",
].join(" ");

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

  try {
    const { config } = await paseo.config.get();
    const env = providerEnvironment.parse(config.providers[provider]?.env) ?? {};
    if (provider === "opencode") {
      const connection = openCodeConnection(env);
      if (!threadId) throw new GoalError("unavailable");
      const goal = await readOpenCodeGoal(connection, threadId, signal);
      return { threadId, goal, liveSeconds: null };
    }
    if (!threadId) return { threadId, goal: null, liveSeconds: null };
    if (provider === "claude") {
      const { goal, clearedObjective } = await readClaudeGoal(
        agent.cwd, env.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR, threadId, signal,
      );
      return { threadId, goal, liveSeconds: null, claudeClearedObjective: clearedObjective };
    }
    const home = await sqliteHome(env, agent.cwd);
    const goal = await readNativeGoal(home, threadId);
    const liveSeconds = goal?.status === "active" && turnStartedAt
      ? estimateGoalSeconds(goal.seconds, goal.updatedAtMs, turnStartedAt, Date.now())
      : null;
    const entry = storedProgress.safeParse(agent.metadata?.[progressMetadataKey]).data;
    const progress = goal && entry?.threadId === threadId && entry.goalId === goal.id &&
      canReportProgress(goal.status, entry.progress) ? entry.progress : null;
    return { threadId, goal, liveSeconds, progress };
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

function claudeAction(edit: ClaudeEdit, before: GoalSnapshot) {
  if (edit.kind === "clear") {
    if (before.goal?.status !== "active") throw new GoalError("noGoal");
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
  interrupt?: { turnId: string; confirmationSignal: AbortSignal },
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

export default function contribute(server: PluginServerContext) {
  const pending = new Set<string>();
  const claudeChanges = new Map<string, ClaudeChange>();
  const lifetime = new AbortController();

  async function rememberGoal(
    paseo: Paseo, agentId: string, provider: GoalProvider, { claudeClearedObjective, ...snapshot }: InspectedGoal,
  ) {
    const agent = await readAgent(paseo, agentId, provider);
    const threadId = agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId ?? null;
    if (snapshot.threadId !== threadId) throw new GoalError("sessionChanged");
    const previous = goalHandoff.safeParse(agent.metadata?.[handoffMetadataKey]).data;
    const { goal } = snapshot;
    if (!goal && previous && (previous.provider !== provider || previous.threadId !== threadId)) {
      return { ...snapshot, handoff: previous };
    }
    if (!threadId || (provider === "claude" && !goal && claudeClearedObjective === undefined)) return snapshot;
    const current = goal && goal.status !== "complete" ? { provider, threadId, objective: goal.objective } : null;
    const unchanged = current
      ? previous?.provider === provider && previous.threadId === threadId && previous.objective === current.objective
      : previous?.provider !== provider || previous.threadId !== threadId;
    if (!unchanged) {
      try {
        await paseo.agents.ref(agentId).setMetadata({ [handoffMetadataKey]: current });
      } catch (error) {
        console.warn("Could not save the Goal handoff", error instanceof Error ? error.name : "UnknownError");
      }
    }
    return snapshot;
  }

  async function readWithHandoff(paseo: Paseo, agentId: string, provider: GoalProvider, signal: AbortSignal) {
    const snapshot = await inspectGoal(paseo, agentId, provider, signal);
    return rememberGoal(paseo, agentId, provider, snapshot);
  }

  async function waitForClaudeTurn(paseo: Paseo, agentId: string, change: ClaudeChange, signal: AbortSignal) {
    for (const milliseconds of [0, 50, 100, 200, 400, 800, 1000]) {
      await delay(milliseconds, undefined, { signal });
      const agent = await readAgent(paseo, agentId, "claude");
      const sessionId = agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId ?? null;
      if (sessionId !== change.threadId) throw new GoalError("sessionChanged");
      if (agent.activeTurn?.turnId && agent.activeTurn.turnId !== change.turnId) throw new GoalError("claudeTurnActive");
      if (agent.status !== "running" && !agent.activeTurn) return;
    }
    throw new GoalError("claudeTurnActive");
  }

  async function withPendingEdit(agentId: string, signal: AbortSignal, edit: () => Promise<GoalSnapshot>) {
    if (pending.has(agentId)) throw new GoalError("busy");
    pending.add(agentId);
    try {
      signal.throwIfAborted();
      return await edit();
    } finally {
      pending.delete(agentId);
    }
  }

  async function applyGoalEdit(
    paseo: Paseo, agentId: string, edit: GoalEdit, signal: AbortSignal, base?: GoalChangeBase,
    provider: GoalProvider = "codex",
  ) {
    if (provider === "claude") {
      const change = claudeChanges.get(agentId);
      if (change?.state === "queued" || change?.state === "applying") throw new GoalError("busy");
    }
    return withPendingEdit(agentId, signal, async () => {
      await readAgent(paseo, agentId, provider);
      await checkGoalCommand(paseo, agentId, provider);

      const before = await inspectGoal(paseo, agentId, provider, signal, false);
      if (base && !matchesExpectedGoal(before, base.threadId, base.expected)) throw new GoalError("goalChanged");

      if (provider === "claude") {
        if (edit.kind !== "set" && edit.kind !== "clear") throw new GoalError("unsupported");
        const action = claudeAction(edit.kind === "set" ? edit : { kind: "clear" }, before);
        const after = await sendGoalCommand(paseo, agentId, action, before, signal, undefined, "claude");
        claudeChanges.delete(agentId);
        return rememberGoal(paseo, agentId, provider, after);
      }

      if (provider === "opencode") {
        if (edit.kind === "append") throw new GoalError("unsupported");
        const action = edit.kind === "create" ? { kind: "set" as const, objective: edit.objective } : edit;
        if (action.kind !== "set" && !before.goal) throw new GoalError("noGoal");
        return rememberGoal(paseo, agentId, provider, await applyOpenCodeEdit(paseo, agentId, action, before, signal));
      }

      if (edit.kind === "create") {
        const action = { kind: "set", objective: edit.objective } as const;
        if (!before.goal) {
          return rememberGoal(paseo, agentId, provider, await sendGoalCommand(paseo, agentId, action, before, signal));
        }

        signal.throwIfAborted();
        const cleared = await sendGoalCommand(paseo, agentId, { kind: "clear" }, before, lifetime.signal);
        const current = await inspectGoal(paseo, agentId, "codex", lifetime.signal);
        if (current.threadId !== cleared.threadId) throw new GoalError("sessionChanged");
        if (current.goal) throw new GoalError("goalChanged");
        if (before.progress) await clearProgress(paseo, agentId);
        return rememberGoal(paseo, agentId, provider, await sendGoalCommand(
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
      return rememberGoal(paseo, agentId, provider, clearedProgress ? { ...after, progress: null } : after);
    });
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

  function reportProgress(paseo: Paseo, agentId: string, goalId: string, progress: GoalProgress, signal: AbortSignal) {
    return withPendingEdit(agentId, signal, async () => {
      const before = await inspectGoal(paseo, agentId, "codex", signal);
      if (!before.goal || !before.threadId) throw new GoalError("noGoal");
      if (before.goal.id !== goalId) throw new GoalError("goalChanged");
      if (!canReportProgress(before.goal.status, progress)) throw new GoalError("progressStatus");
      signal.throwIfAborted();
      try {
        await paseo.agents.ref(agentId).setMetadata({ [progressMetadataKey]: { threadId: before.threadId, goalId, progress } });
      } catch (error) {
        console.warn("Could not write Codex Goal progress", error instanceof Error ? error.name : "UnknownError");
        throw new GoalError("progressWrite");
      }
      return { ...before, progress };
    });
  }

  async function toolResult(action: string, run: () => Promise<GoalSnapshot>) {
    const result = await goalResult(run);
    if ("error" in result) return { isError: true, text: `Could not ${action} the native Goal: ${result.error}.` };
    return { structuredContent: {
      goal: result.goal, progress: result.progress ?? null, ...(result.handoff ? { handoff: result.handoff } : {}),
    } };
  }

  const codexTool = defineAgentTool({
    name: goalToolName,
    title: goalToolTitle,
    description: [
      "Read and manage the native Goal for the current Paseo session. Use this tool for all Goal reads, creation, objective edits, appends, pauses, resumptions, and clears. In Codex, use update_goal only to record completion or a blocker. Do not use the built-in get_goal or create_goal.",
      "For complex work or a growing task queue, proactively check the Goal and keep its objective current when the user's instructions call for tracking that work.",
      "Use read to check the current objective and state. If the Goal is blocked and the user supplies the missing information or otherwise resolves the blocker, verify that the work can proceed, call resume, and continue the existing Goal without waiting for a separate resume request.",
      "If the blocker remains, explain the concrete condition still needed. For a deliberately paused Goal, wait for the user's request to continue.",
      "Use create when the user explicitly asks to start a new Goal or reset its timer. It clears any existing Goal, including its elapsed time, before starting a new one.",
      "Use set to rewrite the current objective, including a blocked Goal, or set an objective if none exists. Both set and append preserve elapsed time and activate the Goal, so defer an edit that would reactivate a Goal that should stay paused or blocked.",
      goalMaintenance,
      progressInstructions,
      handoffInstructions,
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
        z.object({
          kind: z.literal("progress"),
          goalId: z.string().min(1).describe("The current native Goal ID returned by this tool."),
          progress: goalProgress,
        }),
        z.object({ kind: z.literal("read") }),
        z.object({ kind: z.enum(["pause", "resume", "clear"]) }),
      ]),
    }),
    execute({ action }, { agent, paseo, signal }) {
      const editSignal = AbortSignal.any([signal, lifetime.signal]);
      return toolResult(action.kind, () => {
        if (action.kind === "read") return readWithHandoff(paseo, agent.id, "codex", editSignal);
        if (action.kind === "progress") return reportProgress(paseo, agent.id, action.goalId, action.progress, editSignal);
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
        z.object({ kind: z.literal("clear") }),
      ]),
    }),
    async execute({ action }, { agent: { id: agentId }, paseo, signal }) {
      const editSignal = AbortSignal.any([signal, lifetime.signal]);
      try {
        if (action.kind === "read") {
          const before = await readWithHandoff(paseo, agentId, "claude", editSignal);
          const change = claudeChanges.get(agentId);
          return { structuredContent: {
            goal: before.goal, progress: null, ...(before.handoff ? { handoff: before.handoff } : {}),
            ...(change && change.threadId === before.threadId ? {
              change: { state: change.state, ...(change.error ? { error: change.error } : {}) },
            } : {}),
          } };
        }
        const change = claudeChanges.get(agentId);
        if (pending.has(agentId) || change?.state === "queued" || change?.state === "applying") throw new GoalError("busy");
        const agent = await readAgent(paseo, agentId, "claude");
        const threadId = agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId;
        const turnId = agent.activeTurn?.turnId;
        if (!threadId || !turnId) throw new GoalError("unavailable");
        const before = await inspectGoal(paseo, agentId, "claude", editSignal);
        if (before.threadId !== threadId) throw new GoalError("sessionChanged");
        const native = claudeAction(action, before);
        const latest = await readAgent(paseo, agentId, "claude");
        if ((latest.runtimeInfo?.sessionId ?? latest.persistence?.sessionId) !== threadId) {
          throw new GoalError("sessionChanged");
        }
        if (latest.activeTurn?.turnId !== turnId) throw new GoalError("claudeTurnActive");
        editSignal.throwIfAborted();
        const current = claudeChanges.get(agentId);
        if (pending.has(agentId) || current?.state === "queued" || current?.state === "applying") throw new GoalError("busy");
        if (before.goal?.status === "active") {
          return toolResult(action.kind, () => withPendingEdit(agentId, editSignal, async () => {
            const after = await sendGoalCommand(paseo, agentId, native, before, editSignal, undefined, "claude", {
              turnId, confirmationSignal: lifetime.signal,
            });
            claudeChanges.delete(agentId);
            return rememberGoal(paseo, agentId, "claude", after);
          }));
        }
        claudeChanges.set(agentId, {
          threadId, turnId, action: native, before, state: "queued", delivery: new AbortController(),
        });
        return {
          text: "The change is queued for the end of this turn. Finish your reply now. A later Goal Manager read can confirm the outcome.",
          structuredContent: { goal: before.goal, change: { state: "queued" } },
        };
      } catch (error) {
        if (error instanceof GoalError) return { isError: true, text: `Could not ${action.kind} the native Goal: ${error.code}.` };
        throw error;
      }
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
        z.object({ kind: z.enum(["pause", "resume", "clear"]) }),
      ]),
    }),
    execute({ action }, { agent, paseo, signal }) {
      const editSignal = AbortSignal.any([signal, lifetime.signal]);
      return toolResult(action.kind, () => action.kind === "read"
        ? readWithHandoff(paseo, agent.id, "opencode", editSignal)
        : applyGoalEdit(paseo, agent.id, action, editSignal, undefined, "opencode"));
    },
  });

  const toolsByProvider = {
    codex: { tool: codexTool, instructions: codexInstructions },
    claude: { tool: claudeTool, instructions: claudeInstructions },
    opencode: { tool: openCodeTool, instructions: openCodeInstructions },
  };

  server.registerSettings(shortcutSettings);
  server.handle(readGoal, ({ agentId, provider = "codex" }, { paseo }) =>
    goalResult(() => readWithHandoff(paseo, agentId, provider, lifetime.signal)),
  );
  server.handle(changeGoal, ({ agentId, provider = "codex", threadId, expected, action }, { paseo }) =>
    goalResult(() => applyGoalEdit(
      paseo, agentId, action, lifetime.signal, { threadId, expected }, provider,
    )),
  );
  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, context) => {
    if (request.background || request.purpose === "history") return;
    const { provider } = request;
    if (provider !== "codex" && provider !== "claude" && provider !== "opencode") return;
    if (provider === "opencode") {
      const { config } = await context.paseo.config.get();
      const env = providerEnvironment.parse(config.providers.opencode?.env) ?? {};
      if (!(env.PASEO_OPENCODE_SERVER_URL ?? process.env.PASEO_OPENCODE_SERVER_URL)?.trim()) return;
    }
    const { tool, instructions } = toolsByProvider[provider];
    return {
      ...request,
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), instructions],
      tools: [...request.tools, tool],
    };
  });
  const removeTurnHook = server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo, signal }) => {
    const change = claudeChanges.get(agent.id);
    if (agent.provider !== "claude" || change?.state !== "queued" || change.turnId !== turnId) return;
    if (outcome.kind !== "completed") {
      change.state = "failed";
      change.error = outcome.kind;
      return;
    }
    change.state = "applying";
    const deliverySignal = AbortSignal.any([signal, lifetime.signal, change.delivery.signal]);
    try {
      await withPendingEdit(agent.id, deliverySignal, async () => {
        await waitForClaudeTurn(paseo, agent.id, change, deliverySignal);
        const before = await inspectGoal(paseo, agent.id, "claude", deliverySignal);
        if (before.threadId !== change.threadId) throw new GoalError("sessionChanged");
        const expected = change.before.goal;
        if (before.goal?.id !== expected?.id || before.goal?.objective !== expected?.objective ||
          (change.action.kind === "clear" && before.goal?.status !== "active")) throw new GoalError("goalChanged");
        const after = await sendGoalCommand(paseo, agent.id, change.action, before, deliverySignal, undefined, "claude");
        await rememberGoal(paseo, agent.id, "claude", after);
        return after;
      });
      change.state = "applied";
    } catch (error) {
      change.state = "failed";
      change.error = error instanceof GoalError ? error.code : "unconfirmed";
    }
  });
  const removeCloseHook = server.addHook("agent.close.after", async ({ agent }) => {
    if (agent.provider !== "claude") return;
    claudeChanges.get(agent.id)?.delivery.abort();
    claudeChanges.delete(agent.id);
  });
  return () => {
    lifetime.abort();
    removeOpenHook();
    removeTurnHook();
    removeCloseHook();
    claudeChanges.clear();
  };
}
