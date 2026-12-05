import { defineAgentTool, type PluginHandlerContext, type PluginServerContext } from "@getpaseo/plugin/server";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  changeGoal, estimateGoalSeconds, GoalError, goalObjective, goalProgress, isGoalProviderEnabled, matchesExpectedGoal, readGoal,
  type GoalAction, type GoalProgress, type GoalProvider, type GoalSnapshot,
} from "./shared/goal";
import { shortcutSettings } from "./shared/shortcuts";
import { openCodeConnection, readOpenCodeGoal, sendOpenCodeGoal } from "./server/opencode";
import { readNativeGoal, sqliteHome } from "./server/store";

type Paseo = PluginHandlerContext["paseo"];
type GoalChangeBase = Pick<z.output<typeof changeGoal.input>, "threadId" | "expected">;
type GoalEdit = GoalAction | { kind: "create"; objective: string } | { kind: "append"; objective: string };

const providerEnvironment = z.record(z.string(), z.string()).optional();
const progressMetadataKey = "codex-goal.progress";
const storedProgress = z.object({ threadId: z.string(), goalId: z.string(), progress: goalProgress });
const newGoalObjective = goalObjective.refine(
  (objective) => Array.from(objective).length <= 4000,
  "The goal cannot exceed 4000 characters.",
);
const goalMaintenance = [
  "Keep the objective as a concise brief for the remaining work. Preserve the overall outcome, user requirements, current blockers, and any completed results needed for the next steps. Remove finished steps, duplicate notes, and stale details.",
  "Review the objective after a milestone or when new work arrives. If work remains and the brief needs updating, use set to save the full revised objective. Fold new work into that rewrite when the existing objective already needs trimming.",
  "Use append only for a small independent addition to an objective that is already concise and current. Keep routine progress in the chat.",
].join(" ");
const progressInstructions = [
  "For a tracked Goal, use the progress action with its current goalId and progress.kind task when you start or switch to a meaningful task. Keep it to one sentence in the user's language. Routine progress belongs in chat.",
  "Once the native Goal is blocked, use progress.kind blocked to record the concrete reason and, only when the user can resolve it, the exact userAction. Use this action to refresh the panel note if the blocker changes. It never changes the Goal, its state, or its timer.",
  "After resuming, post the task you are taking up. Do not put secrets in progress notes.",
].join(" ");
const goalInstructions = [
  "Always use the Paseo tool codex_goal_manage for Goal reads, creation, objective edits, appends, pauses, resumptions, and clears in this session. If it is deferred, call tool_search for codex_goal_manage. Do not use get_goal or create_goal, or call update_goal to pause. If the Paseo tool is unavailable, report that the requested operation needs Paseo tool injection instead of switching to a built-in tool.",
  "Call codex_goal_manage with action kind create for a new Goal, including the first Goal in a fresh session. This replaces an existing Goal and resets its timer. Use set to rewrite the current objective and keep its timer. Both set and append activate the Goal, so defer maintenance edits while a Goal should stay paused or blocked.",
  goalMaintenance,
  progressInstructions,
  "Use the native update_goal tool only to report actual completion or mark a blocker under Codex's Goal rules.",
  "Proactively use a Goal for complex work or a growing task queue when the user has requested ongoing tracking.",
  "When the user says a missing prerequisite is now available, check the current Goal even if they don't mention it by name. If the Goal is blocked and you can now proceed, call codex_goal_manage with action kind resume before continuing the work. If the tool is deferred, look it up by name. Resume without waiting for a separate request. Leave a deliberately paused Goal paused until the user asks to continue.",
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

async function inspectGoal(
  paseo: Paseo, agentId: string, provider: GoalProvider, signal: AbortSignal,
): Promise<GoalSnapshot> {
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

async function sendGoalCommand(
  paseo: Paseo, agentId: string, action: GoalAction, before: GoalSnapshot, signal: AbortSignal,
  previousGoalId?: string,
) {
  const args = action.kind === "set" ? action.objective : action.kind;
  signal.throwIfAborted();
  await paseo.agents.ref(agentId).send(`/goal ${args}`, { activeTurnBehavior: "steer" });

  for (const milliseconds of [0, 150, 300, 550, 1000, 1500, 2000]) {
    await delay(milliseconds, undefined, { signal });
    const after = await inspectGoal(paseo, agentId, "codex", signal);
    if (before.threadId && after.threadId !== before.threadId) throw new GoalError("sessionChanged");
    if (hasApplied(action, before, after) && (!previousGoalId || after.goal?.id !== previousGoalId)) return after;
  }
  throw new GoalError("unconfirmed");
}

export default function contribute(server: PluginServerContext) {
  const pending = new Set<string>();
  const lifetime = new AbortController();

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

  function applyGoalEdit(
    paseo: Paseo, agentId: string, edit: GoalEdit, signal: AbortSignal, base?: GoalChangeBase,
    provider: GoalProvider = "codex",
  ) {
    return withPendingEdit(agentId, signal, async () => {
      await readAgent(paseo, agentId, provider);
      const handle = paseo.agents.ref(agentId);
      const commands = await handle.commands();
      if (commands.error || !commands.commands.some((command) => command.name === "goal" && command.kind === "command")) {
        throw new GoalError("unsupported");
      }

      const before = await inspectGoal(paseo, agentId, provider, signal);
      if (base && !matchesExpectedGoal(before, base.threadId, base.expected)) throw new GoalError("goalChanged");

      if (provider === "opencode") {
        if (edit.kind === "create" || edit.kind === "append") throw new GoalError("unsupported");
        if (edit.kind !== "set" && !before.goal) throw new GoalError("noGoal");
        return applyOpenCodeEdit(paseo, agentId, edit, before, signal);
      }

      if (edit.kind === "create") {
        const action = { kind: "set", objective: edit.objective } as const;
        if (!before.goal) return await sendGoalCommand(paseo, agentId, action, before, signal);

        signal.throwIfAborted();
        const cleared = await sendGoalCommand(paseo, agentId, { kind: "clear" }, before, lifetime.signal);
        const current = await inspectGoal(paseo, agentId, "codex", lifetime.signal);
        if (current.threadId !== cleared.threadId) throw new GoalError("sessionChanged");
        if (current.goal) throw new GoalError("goalChanged");
        if (before.progress) await clearProgress(paseo, agentId);
        return await sendGoalCommand(paseo, agentId, action, current, lifetime.signal, before.goal.id);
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
      if (before.progress && (!after.goal || (before.progress.kind === "blocked" && after.goal.status === "active"))) {
        await clearProgress(paseo, agentId);
      }
      return after;
    });
  }

  async function clearProgress(paseo: Paseo, agentId: string) {
    try {
      await paseo.agents.ref(agentId).setMetadata({ [progressMetadataKey]: null });
    } catch (error) {
      console.warn("Could not clear Codex Goal progress", error instanceof Error ? error.name : "UnknownError");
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

  const goalTool = defineAgentTool({
    name: "codex_goal_manage",
    description: [
      "Use this tool for all Goal reads, creation, objective edits, appends, pauses, resumptions, and clears in the current Codex session. Do not use get_goal, create_goal, or update_goal for these operations. Use update_goal only to record completion or a blocker under Codex's Goal rules.",
      "For complex work or a growing task queue, proactively check the Goal and keep its objective current when the user's instructions call for tracking that work.",
      "Use read to check the current objective and state. If the Goal is blocked and the user supplies the missing information or otherwise resolves the blocker, verify that the work can proceed, call resume, and continue the existing Goal without waiting for a separate resume request.",
      "If the blocker remains, explain the concrete condition still needed. For a deliberately paused Goal, wait for the user's request to continue.",
      "Use create when the user explicitly asks to start a new Goal or reset its timer. It clears any existing Goal, including its elapsed time, before starting a new one.",
      "Use set to rewrite the current objective, including a blocked Goal, or set an objective if none exists. Both set and append preserve elapsed time and activate the Goal, so defer an edit that would reactivate a Goal that should stay paused or blocked.",
      goalMaintenance,
      progressInstructions,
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
    async execute({ action }, { agent, paseo, signal }) {
      const editSignal = AbortSignal.any([signal, lifetime.signal]);
      const result = await goalResult(() => {
        if (action.kind === "read") return inspectGoal(paseo, agent.id, "codex", editSignal);
        if (action.kind === "progress") return reportProgress(paseo, agent.id, action.goalId, action.progress, editSignal);
        return applyGoalEdit(paseo, agent.id, action, editSignal);
      });
      if ("error" in result) return { isError: true, text: `Could not ${action.kind} the Codex Goal: ${result.error}.` };
      return { structuredContent: { goal: result.goal, progress: result.progress ?? null } };
    },
  });

  server.registerSettings(shortcutSettings);
  server.handle(readGoal, ({ agentId, provider = "codex" }, { paseo }) =>
    isGoalProviderEnabled(provider) ? goalResult(() => inspectGoal(paseo, agentId, provider, lifetime.signal)) :
      { error: "unsupported" as const },
  );
  server.handle(changeGoal, ({ agentId, provider = "codex", threadId, expected, action }, { paseo }) =>
    isGoalProviderEnabled(provider) ? goalResult(() => applyGoalEdit(
      paseo, agentId, action, lifetime.signal, { threadId, expected }, provider,
    )) : { error: "unsupported" as const },
  );
  const removeHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.provider !== "codex" || request.background || request.purpose === "history") return;
    return {
      ...request,
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), goalInstructions],
      tools: [...request.tools, goalTool],
    };
  });
  return () => {
    removeHook();
    lifetime.abort();
  };
}
