import { createInterface } from "node:readline";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { z } from "zod";
import { GoalError } from "../shared/goal";

const replySchema = z.object({ id: z.number(), result: z.unknown().optional() });
const goalReply = z.object({
  goal: z.object({
    threadId: z.string(),
    objective: z.string(),
    status: z.enum(["paused", "blocked"]),
  }),
});
const commandSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("default") }),
  z.object({ mode: z.literal("append"), args: z.array(z.string()).optional() }),
  z.object({ mode: z.literal("replace"), argv: z.tuple([z.string().min(1)], z.string()) }),
]);

export async function createStoppedCodexGoal(
  { cwd, env, command, threadId, objective, status }: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    command?: unknown;
    threadId: string;
    objective: string;
    status: "paused" | "blocked";
  },
  signal: AbortSignal,
  checkDestination: () => Promise<void>,
) {
  const launch = commandSchema.optional().parse(command);
  const [binary, ...prefix] = launch?.mode === "replace" ? launch.argv :
    ["codex", ...(launch?.mode === "append" ? launch.args ?? [] : [])];
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  requestSignal.throwIfAborted();
  const child = spawnProcess(binary, [...prefix, "--enable", "goals", "app-server"], {
    cwd, env: { ...process.env, ...env }, signal: requestSignal, stdio: "pipe",
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  child.on("error", () => lines.close());
  child.stdin.on("error", () => lines.close());
  child.stderr.resume();
  const replies = lines[Symbol.asyncIterator]();
  let id = 0;
  async function request(method: string, params: Record<string, unknown>) {
    requestSignal.throwIfAborted();
    const requestId = ++id;
    child.stdin.write(`${JSON.stringify({ id: requestId, method, params })}\n`);
    while (true) {
      const { value, done } = await replies.next();
      if (done) {
        signal.throwIfAborted();
        throw new GoalError("codexHandoff");
      }
      const reply = replySchema.safeParse(JSON.parse(value)).data;
      if (reply?.id !== requestId) continue;
      if (reply.result === undefined) throw new GoalError("codexHandoff");
      return reply.result;
    }
  }
  try {
    await request("initialize", { clientInfo: { name: "paseo_codex_goal", version: "1" } });
    child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
    const current = z.object({ goal: z.object({}).nullable() }).safeParse(
      await request("thread/goal/get", { threadId }),
    ).data;
    if (!current) throw new GoalError("codexHandoff");
    if (current.goal) throw new GoalError("goalChanged");
    await checkDestination();
    const response = goalReply.safeParse(
      await request("thread/goal/set", { threadId, objective, status }),
    ).data;
    if (response?.goal.threadId !== threadId || response.goal.objective !== objective || response.goal.status !== status) {
      throw new GoalError("unconfirmed");
    }
  } finally {
    lines.close();
    child.stdin.end();
    await terminateProcess(child).catch(() => {});
  }
}
