import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { GoalError, goalSchema, type GoalSnapshot } from "../shared/goal";

type AgentHandle = ReturnType<PluginHandlerContext["paseo"]["agents"]["ref"]>;

export type AntigravityGoal = GoalSnapshot & { commandId?: string };

export const antigravityControl = z.object({
  commandId: z.string(),
  paused: goalSchema.extend({ status: z.literal("paused") }).nullable(),
});

export function antigravityControlKey(sessionId: string) {
  return `codex-goal.antigravity.control.${sessionId}`;
}

const goalCommand = /^\/goal\s+([\s\S]+)$/;
const completionMarker = /<!-- GOAL_COMPLETE -->\s*$/;

export async function readAntigravityGoal(
  handle: AgentHandle, threadId: string, signal: AbortSignal, previousCommandId?: string,
): Promise<AntigravityGoal> {
  const empty = { threadId, goal: null, liveSeconds: null };
  let page = await handle.timeline.refetch({ direction: "tail", limit: 100 });
  const { epoch } = page;
  const segmentStart = (page as typeof page & { activeSegmentStartSeq?: number }).activeSegmentStartSeq;
  const turns = new Map<string, { lastReply?: string; failed?: boolean }>();
  for (;;) {
    signal.throwIfAborted();
    if (page.error || page.epoch !== epoch || page.staleCursor || page.gap) throw new GoalError("read");
    for (const { provider, item, turnId, seqStart } of [...page.entries].reverse()) {
      if (!previousCommandId && segmentStart !== undefined && seqStart < segmentStart) return empty;
      if (provider !== "antigravity" || !turnId || (previousCommandId && turnId !== previousCommandId)) continue;
      const turn = turns.get(turnId) ?? {};
      turns.set(turnId, turn);
      if (item.type === "assistant_message") turn.lastReply ??= item.text;
      if (item.type === "error") turn.failed = true;
      const text = item.type === "user_message" ? item.text :
        item.type === "tool_call" ? item.agentMessage?.text : undefined;
      const objective = text?.trim().match(goalCommand)?.[1]?.trim();
      if (!objective) continue;

      if (previousCommandId) {
        return turn.failed || completionMarker.test(turn.lastReply ?? "") ? empty : {
          ...empty, commandId: turnId,
          goal: { id: turnId, objective, status: "active", seconds: null },
        };
      }
      const current = (await handle.refresh())?.agent;
      const sessionId = current?.runtimeInfo?.sessionId ?? current?.persistence?.sessionId;
      if (current?.provider !== "antigravity" || sessionId !== threadId) throw new GoalError("sessionChanged");
      const running = current.activeTurn?.turnId === turnId && current.status === "running";
      const control = antigravityControl.safeParse(current.metadata?.[antigravityControlKey(threadId)]).data;
      if (segmentStart === undefined && !running) return empty;
      const complete = !running && !turn.failed && completionMarker.test(turn.lastReply ?? "");
      if (!running && control?.commandId === turnId && !(complete && control.paused)) {
        return { ...empty, commandId: turnId, goal: control.paused };
      }
      if (turn.failed || (!complete && !running)) return { ...empty, commandId: turnId, unconfirmed: true };
      return {
        ...empty, commandId: turnId,
        goal: { id: turnId, objective, status: complete ? "complete" : "active", seconds: null },
      };
    }
    if (!page.hasOlder || !page.startCursor ||
      (!previousCommandId && (segmentStart === undefined || page.startCursor.seq <= segmentStart))) {
      return empty;
    }
    page = await handle.timeline.refetch({ direction: "before", cursor: page.startCursor, limit: 100 });
  }
}
