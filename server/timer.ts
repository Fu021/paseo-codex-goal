import { z } from "zod";
import { goalSchema, type GoalSnapshot } from "../shared/goal";

export const timerMetadataKey = "codex-goal.timer";

// One provider-neutral timer per agent. It counts time spent in agent turns while the Goal is active,
// stops on pause or any other state, and follows the Goal across provider switches and resumptions.
export const goalTimer = z.object({
  objective: z.string(),
  goalId: z.string(),
  provider: z.string(),
  threadId: z.string().nullable(),
  status: goalSchema.shape.status,
  seconds: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  /** Time carried into a Codex Goal. Codex then reports the rest from its own timer. */
  nativeBase: z.number().int().nonnegative().optional(),
});
export type GoalTimer = z.infer<typeof goalTimer>;

/**
 * observe: a read. carry: set, append, pause, or resume keeps the time. handoff: adopting another provider's Goal
 * keeps its time even with an edited objective. create: a new Goal resets the time unless it adopts the same objective.
 */
export type TimerIntent = "observe" | "carry" | "handoff" | "create" | "clear";

export function readTimer(metadata: Record<string, unknown> | undefined) {
  return goalTimer.safeParse(metadata?.[timerMetadataKey]).data ?? null;
}

function elapsedSince(timer: GoalTimer, turnStartedAt: number | null, now: number) {
  if (timer.status !== "active" || turnStartedAt === null) return 0;
  return Math.floor(Math.max(0, now - Math.max(turnStartedAt, timer.updatedAt)) / 1000);
}

export function liveTimerSeconds(timer: GoalTimer, turnStartedAt: number | null, now: number) {
  return timer.status === "active" && turnStartedAt !== null ? timer.seconds + elapsedSince(timer, turnStartedAt, now) : null;
}

function commit(timer: GoalTimer, turnStartedAt: number | null, now: number): GoalTimer {
  return { ...timer, seconds: timer.seconds + elapsedSince(timer, turnStartedAt, now), updatedAt: now };
}

export function syncTimer({
  timer, snapshot, provider, intent, turnStartedAt, now, turnEnded = false, previousGoalId,
}: {
  timer: GoalTimer | null;
  snapshot: GoalSnapshot;
  provider: string;
  intent: TimerIntent;
  turnStartedAt: number | null;
  now: number;
  turnEnded?: boolean;
  /** The Goal an edit replaced. Its time carries over to the edited Goal. */
  previousGoalId?: string;
}): GoalTimer | null {
  const goal = snapshot.goal;
  const sameSession = timer?.provider === provider && timer.threadId === snapshot.threadId;
  if (!goal) {
    if (intent === "clear" || intent === "create") return null;
    // Keep the time with the Goal, so another provider can continue it after a switch.
    return timer && sameSession && turnEnded ? commit(timer, turnStartedAt, now) : timer;
  }
  const continues = timer && (
    (sameSession
      ? timer.goalId === goal.id ||
        (intent !== "observe" && intent !== "create" && timer.goalId === previousGoalId && timer.status !== "complete")
      : timer.status !== "complete" && (intent === "handoff" || timer.objective === goal.objective))
  );
  const identity = { objective: goal.objective, goalId: goal.id, provider, threadId: snapshot.threadId };
  const native = goal as typeof goal & { updatedAtMs?: number };
  if (provider === "codex" && typeof goal.seconds === "number" && typeof native.updatedAtMs === "number") {
    let nativeBase = 0;
    if (continues) {
      nativeBase = sameSession && timer.goalId === goal.id && timer.nativeBase !== undefined ? timer.nativeBase :
        Math.max(0, timer.seconds - goal.seconds);
    }
    return { ...identity, status: goal.status, seconds: nativeBase + goal.seconds, updatedAt: native.updatedAtMs, nativeBase };
  }
  if (!continues) {
    // A Goal found during its running turn has been active since that turn started.
    const updatedAt = intent === "observe" && goal.status === "active" && turnStartedAt !== null ? turnStartedAt : now;
    return { ...identity, status: goal.status, seconds: 0, updatedAt };
  }
  // Time from another session stops at the switch and resumes from the adoption.
  const { nativeBase: _, ...own } = timer;
  const folded = !sameSession ? { ...own, updatedAt: now } :
    turnEnded || timer.status !== goal.status ? commit(own, turnStartedAt, now) : own;
  return { ...folded, ...identity, status: goal.status };
}

/** Folds a finished turn into the time without changing which Goal the timer follows. */
export function commitTurn(
  timer: GoalTimer | null, provider: string, threadId: string | null, turnStartedAt: number | null, now: number,
) {
  if (!timer || timer.provider !== provider || timer.threadId !== threadId || timer.nativeBase !== undefined) return timer;
  return commit(timer, turnStartedAt, now);
}

export function sameTimer(left: GoalTimer | null, right: GoalTimer | null) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function applyTimer(snapshot: GoalSnapshot, timer: GoalTimer | null, turnStartedAt: number | null, now: number) {
  if (!snapshot.goal || !timer) return { ...snapshot, liveSeconds: snapshot.goal ? snapshot.liveSeconds : null };
  const { updatedAtMs: _, ...goal } = snapshot.goal as typeof snapshot.goal & { updatedAtMs?: number };
  const liveSeconds = timer.nativeBase === undefined ? liveTimerSeconds(timer, turnStartedAt, now) :
    snapshot.liveSeconds === null ? null : timer.nativeBase + snapshot.liveSeconds;
  return { ...snapshot, goal: { ...goal, seconds: timer.seconds }, liveSeconds };
}
