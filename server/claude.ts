import { open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { GoalError, goalSchema, type Goal } from "../shared/goal";

export function claudePauseKey(sessionId: string) {
  return `codex-goal.claude.pause.${sessionId}`;
}

export const claudePausedGoal = goalSchema.extend({ status: z.literal("paused") });

const statusRecord = z.object({
  uuid: z.uuid(),
  attachment: z.object({
    type: z.literal("goal_status"),
    condition: z.string().min(1),
    met: z.boolean(),
    sentinel: z.literal(true).optional(),
    failed: z.literal(true).optional(),
    reason: z.string().optional(),
  }),
});

async function openTranscript(cwd: string, configDir: string | undefined, sessionId: string) {
  if (!z.uuid().safeParse(sessionId).success) throw new GoalError("claudeVersion");
  const root = join(configDir ? resolve(cwd, configDir) : join(homedir(), ".claude"), "projects");
  const filename = `${sessionId}.jsonl`;
  const canonical = await realpath(cwd).catch(() => cwd);
  const project = (process.platform === "darwin" ? canonical.normalize("NFC") : canonical)
    .replace(/[^a-z0-9]/gi, "-");
  const currentFile = await open(join(root, project, filename), "r").catch(ignoreMissing);
  if (currentFile) return currentFile;

  const projects = await readdir(root, { withFileTypes: true }).catch(ignoreMissing);
  for (const directory of projects ?? []) {
    if (!directory.isDirectory() || directory.name === project) continue;
    const file = await open(join(root, directory.name, filename), "r").catch(ignoreMissing);
    if (file) return file;
  }
}

function ignoreMissing(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
}

async function* recentRecords(file: NonNullable<Awaited<ReturnType<typeof openTranscript>>>, signal: AbortSignal) {
  let position = (await file.stat()).size;
  let suffix = Buffer.alloc(0);
  let hasTrailingNewline = false;
  while (position > 0) {
    signal.throwIfAborted();
    const chunk = Buffer.alloc(Math.min(position, 64 * 1024));
    position -= chunk.length;
    const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
    if (bytesRead !== chunk.length) throw new GoalError("read");
    let end = chunk.length - 1;
    for (let start = chunk.lastIndexOf(10, end); start !== -1; start = chunk.lastIndexOf(10, end)) {
      if (hasTrailingNewline) yield Buffer.concat([chunk.subarray(start + 1, end + 1), suffix]).toString("utf8");
      hasTrailingNewline = true;
      suffix = Buffer.alloc(0);
      end = start - 1;
      if (end < 0) break;
    }
    suffix = Buffer.concat([chunk.subarray(0, end + 1), suffix]);
  }
  if (hasTrailingNewline && suffix.length) yield suffix.toString("utf8");
}

export async function readClaudeGoal(
  cwd: string, configDir: string | undefined, sessionId: string, signal: AbortSignal,
  paused?: z.infer<typeof claudePausedGoal>,
): Promise<{ goal: Goal | null; clearedObjective?: string }> {
  const file = await openTranscript(cwd, configDir, sessionId);
  if (!file) return { goal: null };

  let terminal: Pick<Goal, "status" | "reason"> | undefined;
  let condition: string | undefined;
  let foundGoalRecord = false;
  let clearedObjective: string | undefined;
  try {
    for await (const line of recentRecords(file, signal)) {
      if (!line.includes('"goal_status"')) continue;
      const record = JSON.parse(line);
      if (record.type !== "attachment" || record.sessionId !== sessionId || record.isSidechain !== false ||
        record.attachment?.type !== "goal_status") continue;
      const parsed = statusRecord.safeParse(record);
      if (!parsed.success) throw new GoalError("claudeVersion");
      const { uuid, attachment } = parsed.data;
      if (attachment.sentinel) {
        if (clearedObjective !== undefined) {
          const matchesPause = paused && !attachment.met && uuid === paused.id && attachment.condition === clearedObjective;
          return { goal: matchesPause ? paused : null, clearedObjective };
        }
        if (attachment.met) {
          if (!paused || paused.objective !== attachment.condition) {
            return { goal: null, clearedObjective: attachment.condition };
          }
          clearedObjective = attachment.condition;
          continue;
        }
        if (condition && attachment.condition !== condition) throw new GoalError("claudeVersion");
        return { goal: { id: uuid, objective: attachment.condition, status: "active", seconds: null, ...terminal } };
      }
      if (!foundGoalRecord) {
        foundGoalRecord = true;
        condition = attachment.condition;
        if (attachment.failed) terminal = { status: "blocked", reason: attachment.reason };
        else if (attachment.met) terminal = { status: "complete" };
      }
    }
    if (clearedObjective !== undefined) return { goal: null, clearedObjective };
    if (foundGoalRecord) throw new GoalError("claudeVersion");
    return { goal: null };
  } finally {
    await file.close();
  }
}
