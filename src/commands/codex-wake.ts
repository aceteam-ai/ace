import { Command, InvalidArgumentError } from "commander";
import { spawn } from "node:child_process";
import which from "which";

/**
 * Wake an idle Codex session through Codex's own message queue.
 *
 * This is a narrow primitive. The caller (a host-side scheduler) picks the
 * target from the control plane's session listing and owns retry, backoff and
 * coalescing. Nothing here reads terminal state, sends keystrokes, or falls back
 * to another thread: a refusal or a failure is returned as a typed error.
 */

export type CodexWakeCode =
  | "invalid_session_id"
  | "not_idle"
  | "nothing_pending"
  | "codex_unavailable"
  | "session_not_found"
  | "unreachable"
  | "timeout"
  | "queue_failed";

const messages: Record<CodexWakeCode, string> = {
  invalid_session_id: "The Codex session id must be a UUID; session names are not accepted.",
  not_idle: "The session is not idle, so no wake was queued.",
  nothing_pending: "The session has no pending messages, so no wake was queued.",
  codex_unavailable: "The codex command was not found or could not be started.",
  session_not_found: "Codex has no session with that id.",
  unreachable: "The Codex app server could not be reached.",
  timeout: "codex queue did not finish in time; the wake may or may not be queued.",
  queue_failed: "codex queue failed.",
};

export class CodexWakeError extends Error {
  constructor(readonly code: CodexWakeCode) {
    super(messages[code]);
    this.name = "CodexWakeError";
  }
}

/** Constant wake text. Bus message bodies are never forwarded to Codex. */
export const WAKE_MESSAGE = "AceTeam messages are pending; drain session_inbox and continue.";

export interface CodexWakeRequest {
  /** The registered Codex thread UUID. Names, cwd and rollout lookups are not used. */
  harnessSessionId: string;
  /** Session state as reported by the control plane. Only "idle" is eligible. */
  state: string;
  /** Pending message count as reported by the control plane. */
  pending: number;
}

export interface CodexWakeOptions {
  codexBin?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function classify(stderr: string): CodexWakeCode {
  if (/no rollout found|thread not found|no such (thread|session)/i.test(stderr)) return "session_not_found";
  if (/failed to connect|connection refused|no such file or directory|app-server/i.test(stderr)) return "unreachable";
  return "queue_failed";
}

export async function wakeCodexSession(request: CodexWakeRequest, options: CodexWakeOptions = {}): Promise<{ status: "queued" }> {
  if (!uuid.test(request.harnessSessionId)) throw new CodexWakeError("invalid_session_id");
  if (request.state !== "idle") throw new CodexWakeError("not_idle");
  if (!Number.isInteger(request.pending) || request.pending < 1) throw new CodexWakeError("nothing_pending");

  const env = options.env ?? process.env;
  const bin = options.codexBin ?? (await which("codex", { nothrow: true, path: env.PATH }));
  if (!bin) throw new CodexWakeError("codex_unavailable");

  return await new Promise((resolve, reject) => {
    // Argv array, no shell, no stdin and no terminal attached. The child leads its
    // own process group so a timeout can end a launcher and the native binary it
    // spawned, not just the direct child.
    const child = spawn(bin, ["queue", "--thread", request.harnessSessionId, "--message", WAKE_MESSAGE], {
      env, shell: false, detached: true, stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    let settled = false;
    const finish = (error?: CodexWakeError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve({ status: "queued" });
    };
    const timer = setTimeout(() => {
      // Settle from the timer: never wait for the pipe to close behind a survivor.
      try { if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      child.stderr.destroy();
      finish(new CodexWakeError("timeout"));
    }, options.timeoutMs ?? 10_000);
    // Codex output is classified, never echoed: it can contain the thread id and paths.
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 8192) stderr += chunk.toString("utf8"); });
    child.on("error", () => finish(new CodexWakeError("codex_unavailable")));
    child.on("close", code => finish(code === 0 ? undefined : new CodexWakeError(classify(stderr))));
  });
}

/** Strict decimal count; anything else is a usage error, not a pending count of zero. */
function parsePending(value: string): number {
  if (!/^\d{1,9}$/.test(value)) throw new InvalidArgumentError("Pending must be a non-negative decimal integer.");
  return Number(value);
}

export const wakeCommand = new Command("wake")
  .description("Queue a wake message for an idle Codex session using codex queue")
  .requiredOption("--harness-session-id <uuid>", "Registered Codex thread UUID")
  .requiredOption("--state <state>", "Session state from the control plane; only idle is woken")
  .requiredOption("--pending <count>", "Pending message count from the control plane", parsePending)
  .action(async (options: { harnessSessionId: string; state: string; pending: number }, command: Command) => {
    const { json, quiet } = command.optsWithGlobals() as { json?: boolean; quiet?: boolean };
    try {
      await wakeCodexSession({ harnessSessionId: options.harnessSessionId, state: options.state, pending: options.pending });
      if (!quiet) process.stdout.write(json ? `${JSON.stringify({ status: "queued" })}\n` : "Queued wake for the Codex session.\n");
    } catch (error) {
      if (!(error instanceof CodexWakeError)) throw error;
      process.stderr.write(json ? `${JSON.stringify({ error: { code: error.code, message: error.message } })}\n` : `Error: ${error.code}: ${error.message}\n`);
      process.exitCode = 1;
    }
  });
