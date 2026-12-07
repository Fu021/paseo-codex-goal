import { createHash, randomUUID } from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { GoalError, goalProgress, goalSchema, type GoalAction, type GoalSnapshot } from "../shared/goal";

type AgentHandle = ReturnType<PluginHandlerContext["paseo"]["agents"]["ref"]>;
type Agent = NonNullable<Awaited<ReturnType<AgentHandle["refresh"]>>>["agent"];
type PluginEdit = GoalAction | { kind: "create" | "append"; objective: string } | { kind: "complete" };

const storedGoal = z.object({ goal: goalSchema, progress: goalProgress.nullable() });

function goalKey(provider: string, threadId: string | null) {
  const identity = createHash("sha256").update(JSON.stringify([provider, threadId])).digest("hex");
  return `codex-goal.session.${identity}`;
}

export function readPluginGoal(agent: Agent): GoalSnapshot {
  const threadId = agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId ?? null;
  const stored = storedGoal.safeParse(agent.metadata?.[goalKey(agent.provider, threadId)]).data;
  return { threadId, goal: stored?.goal ?? null, liveSeconds: null, progress: stored?.progress ?? null, source: "plugin" };
}

export async function writePluginGoal(
  handle: AgentHandle, provider: string, before: GoalSnapshot, next: GoalSnapshot, signal: AbortSignal,
) {
  const current = (await handle.refresh())?.agent;
  if (!current || current.archivedAt || current.providerUnavailable) throw new GoalError("unavailable");
  if (current.provider !== provider || readPluginGoal(current).threadId !== before.threadId) {
    throw new GoalError("sessionChanged");
  }
  signal.throwIfAborted();
  try {
    await handle.setMetadata({
      [goalKey(provider, before.threadId)]: next.goal ? { goal: next.goal, progress: next.progress ?? null } : null,
    });
  } catch (error) {
    signal.throwIfAborted();
    throw new GoalError("goalWrite");
  }
  return next;
}

export function editPluginGoal(before: GoalSnapshot, edit: PluginEdit): GoalSnapshot {
  const previous = before.goal;
  if ("objective" in edit) {
    let objective = edit.objective;
    if (edit.kind === "append") {
      if (!previous) throw new GoalError("noGoal");
      objective = `${previous.objective.trimEnd()}\n\n${objective}`;
    }
    if (Array.from(objective).length > 4000) throw new GoalError("objectiveLength");
    const id = edit.kind === "create" ? randomUUID() : previous?.id ?? randomUUID();
    return { ...before, goal: { id, objective, status: "active", seconds: null }, progress: null };
  }
  if (!previous) throw new GoalError("noGoal");
  if (edit.kind === "clear") return { ...before, goal: null, progress: null };
  if (previous.status === "complete" && edit.kind !== "complete") throw new GoalError("progressStatus");
  const status = edit.kind === "pause" ? "paused" : edit.kind === "resume" ? "active" : "complete";
  return { ...before, goal: { ...previous, status }, progress: null };
}
