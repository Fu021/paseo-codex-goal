import { z } from "zod";
import { GoalError, reservedObjectives, type GoalAction } from "../shared/goal";

const nativeGoal = z.object({
  id: z.string(),
  objective: z.string(),
  status: z.enum(["active", "paused", "complete"]),
  rounds: z.number().int().nonnegative(),
  reason: z.string().optional(),
});
const goalResponse = z.object({ output: nativeGoal.nullable() });
const sessionResponse = z.object({ data: z.object({ id: z.string() }) });

export function openCodeConnection(env: Record<string, string>) {
  const rawUrl = (env.PASEO_OPENCODE_SERVER_URL ?? process.env.PASEO_OPENCODE_SERVER_URL)?.trim();
  if (!rawUrl) throw new GoalError("openCodeConnection");
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new GoalError("openCodeConnection");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new GoalError("openCodeConnection");
  }
  const password = env.PASEO_OPENCODE_SERVER_PASSWORD ?? process.env.PASEO_OPENCODE_SERVER_PASSWORD;
  return {
    baseUrl: url.href.replace(/\/$/, ""),
    authorization: password ? `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` : undefined,
  };
}

type OpenCodeConnection = ReturnType<typeof openCodeConnection>;

async function request(
  connection: OpenCodeConnection, path: string, signal: AbortSignal, body?: object,
) {
  const headers = new Headers();
  if (connection.authorization) headers.set("Authorization", connection.authorization);
  if (body) headers.set("Content-Type", "application/json");
  return fetch(connection.baseUrl + path, {
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
    headers,
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
  });
}

export async function readOpenCodeGoal(connection: OpenCodeConnection, sessionId: string, signal: AbortSignal) {
  const session = await request(connection, `/api/session/${encodeURIComponent(sessionId)}`, signal);
  if (session.status === 404) throw new GoalError("openCodeConnection");
  if (!session.ok) throw new GoalError("read");
  if (sessionResponse.parse(await session.json()).data.id !== sessionId) throw new GoalError("sessionChanged");

  const response = await request(connection, "/api/rpc/opencode.goal/get", signal, { input: { sessionID: sessionId } });
  if (response.status === 404) throw new GoalError("unsupported");
  if (!response.ok) throw new GoalError("read");
  const { output } = goalResponse.parse(await response.json());
  return output && { ...output, seconds: null };
}

export async function sendOpenCodeGoal(
  connection: OpenCodeConnection, sessionId: string, action: GoalAction, signal: AbortSignal,
) {
  let text: string = action.kind;
  if (action.kind === "set") {
    const objective = action.objective;
    if (objective.length > 4000 || reservedObjectives.test(objective)) throw new GoalError("openCodeObjective");
    text = `"${objective}"`;
  }
  const response = await request(connection, `/api/session/${encodeURIComponent(sessionId)}/command`, signal, {
    name: "goal", text, files: [],
  });
  if (!response.ok) throw new GoalError("unconfirmed");
}
