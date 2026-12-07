import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const goalIdentity = z.object({
  id: z.string(),
  objective: z.string(),
  status: z.enum(["active", "paused", "blocked", "usage_limited", "budget_limited", "complete"]),
});

export const goalSchema = goalIdentity.extend({
  seconds: z.number().int().nonnegative().nullable(),
  rounds: z.number().int().nonnegative().optional(),
  reason: z.string().optional(),
});

const goalProvider = z.string().min(1);

export const goalHandoff = z.object({
  provider: goalProvider,
  threadId: z.string(),
  objective: z.string(),
  status: goalIdentity.shape.status.exclude(["complete"]).optional(),
  seconds: z.number().int().nonnegative().optional(),
});

export function supportsCodexHandoff(provider: string | undefined) {
  return provider === "claude" || provider === "antigravity";
}

const goalProviderNames = new Map([
  ["codex", "Codex"],
  ["opencode", "OpenCode"],
  ["claude", "Claude Code"],
  ["antigravity", "Antigravity"],
  ["copilot", "GitHub Copilot"],
  ["hoplite", "Hoplite"],
  ["muse", "Muse Code"],
  ["omp", "Oh My Pi"],
  ["pi", "Pi"],
]);

export function goalProviderName(provider: GoalProvider) {
  return goalProviderNames.get(provider) ?? provider;
}

const progressText = z.string().trim().min(1).max(240);
export const goalProgress = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("task"),
    task: progressText.describe("The current task in one concise sentence."),
  }),
  z.object({
    kind: z.literal("blocked"),
    reason: progressText.describe("The concrete condition preventing further work."),
    userAction: progressText.optional().describe("What the user needs to do, when they can resolve the blocker."),
  }),
]);

export const snapshotSchema = z.object({
  threadId: z.string().nullable(),
  goal: goalSchema.nullable(),
  liveSeconds: z.number().int().nonnegative().nullable(),
  progress: goalProgress.nullable().optional(),
  handoff: goalHandoff.optional(),
  source: z.literal("plugin").optional(),
  unconfirmed: z.literal(true).optional(),
});

const goalError = z.enum([
  "unavailable", "read", "busy", "unsupported", "goalChanged", "noGoal", "sessionChanged", "unconfirmed",
  "progressStatus", "progressWrite", "goalWrite", "objectiveLength", "antigravityTurnActive",
  "openCodeConnection", "openCodeObjective", "claudeObjective", "claudeVersion", "claudeTurnActive", "codexHandoff",
]);
const goalResult = z.union([snapshotSchema, z.object({ error: goalError })]);

export class GoalError extends Error {
  constructor(readonly code: z.infer<typeof goalError>) {
    super(code);
  }
}

export async function unwrapGoal(result: Promise<z.infer<typeof goalResult>>) {
  const value = await result;
  if ("error" in value) throw new GoalError(value.error);
  return value;
}

export function estimateGoalSeconds(seconds: number, updatedAtMs: number, turnStartedAt: string, now: number) {
  const turnStart = Date.parse(turnStartedAt);
  if (!Number.isFinite(turnStart)) return null;
  const baseline = Math.max(turnStart, updatedAtMs);
  return seconds + Math.floor(Math.max(0, now - baseline) / 1000);
}

export const readGoal = defineRpc({
  name: "goal.read",
  input: z.object({ agentId: z.string().min(1), provider: goalProvider.optional() }),
  output: goalResult,
});

export const reservedObjectives = /^(pause|resume|clear)$/i;

export function isClaudeGoalObjective(objective: string) {
  return objective.length <= 4000 && !/^(clear|stop|off|reset|none|cancel)$/i.test(objective);
}

export const goalObjective = z.string().trim().min(1).refine(
  (objective) => !reservedObjectives.test(objective),
  "The goal cannot be pause, resume, or clear.",
);

export const changeGoal = defineRpc({
  name: "goal.change",
  input: z.object({
    agentId: z.string().min(1),
    provider: goalProvider.optional(),
    threadId: z.string().nullable(),
    expected: goalIdentity.nullable(),
    handoff: goalHandoff.optional(),
    action: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("set"),
        objective: goalObjective,
      }),
      z.object({ kind: z.enum(["pause", "resume", "clear"]) }),
    ]),
  }),
  output: goalResult,
});

export type Goal = z.infer<typeof goalSchema>;
export type GoalProvider = z.infer<typeof goalProvider>;
export type GoalSnapshot = z.infer<typeof snapshotSchema>;
export type GoalAction = z.input<typeof changeGoal.input>["action"];
export type GoalProgress = z.infer<typeof goalProgress>;
export type GoalHandoff = z.infer<typeof goalHandoff>;

export function matchesExpectedGoal(
  snapshot: GoalSnapshot,
  threadId: string | null,
  expected: z.infer<typeof goalIdentity> | null,
) {
  const goal = snapshot.goal;
  return (threadId === snapshot.threadId || (threadId === null && goal === null)) &&
    expected?.id === goal?.id && expected?.objective === goal?.objective && expected?.status === goal?.status;
}

export function formatDuration(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const remainder = seconds % 60;
  const clock = `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
  return hours > 0 ? `${hours}:${clock}` : clock;
}
