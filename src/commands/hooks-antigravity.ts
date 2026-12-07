import { readFile, mkdir, writeFile, rename, stat, unlink } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ControlPlaneClient, unwrapToolResult, type McpResult } from "../utils/control-plane.js";
import { loadConfig } from "../utils/config.js";

/**
 * Antigravity CLI (agy) hooks.
 *
 * agy does not read hooks from settings.json. It reads `hooks.json`: a JSON object whose
 * top-level keys are hook names. Handlers are shell commands only, so there is no MCP
 * connection to reuse; each handler runs `ace hooks run`, which calls the control plane
 * with the stored ace login. The hook file therefore never holds credentials.
 */

type JsonObject = Record<string, unknown>;
export type AntigravityScope = "user" | "project";
export type AntigravityEvent = "SessionStart" | "PreInvocation" | "PreToolUse" | "PostToolUse" | "Stop";

export class AntigravityHookError extends Error {}

/** Name of the hook entry this installer owns inside hooks.json. */
export const HOOK_NAME = "aceteam";
export const RUN_PREFIX = "ace hooks run --harness antigravity";
export const antigravityEvents: readonly AntigravityEvent[] = ["SessionStart", "PreInvocation", "PreToolUse", "PostToolUse", "Stop"];
/** Events agy documents with a `matcher` group wrapper; the others are flat handler lists. */
const grouped = new Set<string>(["PreToolUse", "PostToolUse"]);
/** Seconds agy waits for each handler. The runner abandons its network call well before this. */
const timeouts: Record<AntigravityEvent, number> = { SessionStart: 5, PreInvocation: 5, PreToolUse: 5, PostToolUse: 5, Stop: 15 };
const DEADLINE_MARGIN_MS = 1500;

export function antigravityHooksPath(scope: AntigravityScope, home = homedir(), cwd = process.cwd()): string {
  return scope === "user" ? join(home, ".gemini", "config", "hooks.json") : join(cwd, ".agents", "hooks.json");
}

function object(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function handler(event: AntigravityEvent, name?: string): JsonObject {
  // agy treats any PreToolUse stdout it cannot parse as a decision (an empty object denies the
  // tool), so the generated command discards stdout for that event.
  const command = `${RUN_PREFIX} --event ${event}${name ? ` --name ${name}` : ""}${event === "PreToolUse" ? " >/dev/null" : ""}`;
  return { type: "command", command, timeout: timeouts[event] };
}

/** The hook entry written under HOOK_NAME. */
export function antigravityHooks(name?: string): Record<AntigravityEvent, unknown[]> {
  const entry = {} as Record<AntigravityEvent, unknown[]>;
  for (const event of antigravityEvents) entry[event] = grouped.has(event) ? [{ matcher: "*", hooks: [handler(event, name)] }] : [handler(event, name)];
  return entry;
}

function isOurs(value: unknown): boolean {
  if (!object(value) || value.type === "prompt" || typeof value.command !== "string") return false;
  const command = value.command;
  // A shared prefix is not enough: `... --harness antigravity-custom` belongs to someone else.
  return command === RUN_PREFIX || (command.startsWith(RUN_PREFIX) && /\s/.test(command.charAt(RUN_PREFIX.length)));
}

/** Text from an untrusted hook file, made safe to print: no control or bidi characters, bounded. */
function safe(text: string, max = 120): string {
  const clean = text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu, "?");
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}

function parseConfig(text: string): JsonObject {
  let config: unknown;
  try { config = JSON.parse(text); }
  catch { throw new AntigravityHookError("Hook configuration is not valid JSON; the file was not changed."); }
  if (!object(config)) throw new AntigravityHookError("Hook configuration must be a JSON object of named hooks.");
  return config;
}

/** Handlers of one event, whether it is a flat list or a list of matcher groups. */
function handlersOf(entries: unknown): unknown[] {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap(item => (object(item) && Array.isArray(item.hooks) ? item.hooks : [item]));
}

/** Our handlers with the container they sit in, so a moved or re-matched handler counts as a change. */
function oursShape(entries: unknown): unknown[] {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((item): unknown[] => {
    if (object(item) && Array.isArray(item.hooks)) {
      const ours = item.hooks.filter(isOurs);
      return ours.length ? [{ matcher: item.matcher, hooks: ours }] : [];
    }
    return isOurs(item) ? [{ flat: item }] : [];
  });
}

function dropOurs(entries: unknown[], removed: string[], event: string): unknown[] {
  return entries.flatMap(item => {
    if (object(item) && Array.isArray(item.hooks)) {
      const kept = item.hooks.filter(hook => {
        if (!isOurs(hook)) return true;
        removed.push(event);
        return false;
      });
      return kept.length ? [{ ...item, hooks: kept }] : [];
    }
    if (isOurs(item)) { removed.push(event); return []; }
    return [item];
  });
}

export function mergeAntigravityHooks(existing: JsonObject, name?: string): { config: JsonObject; changes: string[] } {
  const config = structuredClone(existing);
  const changes: string[] = [];
  if (config[HOOK_NAME] !== undefined && !object(config[HOOK_NAME])) throw new AntigravityHookError(`The "${HOOK_NAME}" hook entry is not an object; the file was not changed.`);
  const current = object(config[HOOK_NAME]) ? { ...config[HOOK_NAME] } : {};
  for (const event of antigravityEvents) {
    if (current[event] !== undefined && !Array.isArray(current[event])) throw new AntigravityHookError(`"${HOOK_NAME}.${event}" is not a list; the file was not changed.`);
  }
  const desired = antigravityHooks(name);
  const before = structuredClone(current);
  for (const event of antigravityEvents) {
    const kept = dropOurs(Array.isArray(current[event]) ? current[event] : [], [], event);
    current[event] = [...kept, ...desired[event]];
  }
  // Drop our handlers from events this version no longer installs.
  for (const [event, entries] of Object.entries(current)) {
    if (antigravityEvents.includes(event as AntigravityEvent) || !Array.isArray(entries)) continue;
    const kept = dropOurs(entries, [], event);
    if (kept.length) current[event] = kept; else delete current[event];
  }
  for (const event of antigravityEvents) {
    const wasInstalled = oursShape(before[event]);
    if (!wasInstalled.length) changes.push(`add ${event}`);
    else if (!isDeepStrictEqual(wasInstalled, oursShape(current[event]))) changes.push(`update ${event}`);
  }
  for (const event of Object.keys(before)) {
    if (!antigravityEvents.includes(event as AntigravityEvent) && handlersOf(before[event]).some(isOurs)) changes.push(`remove ${safe(event)}`);
  }
  config[HOOK_NAME] = current;
  return { config, changes };
}

export function removeAntigravityHooks(existing: JsonObject): { config: JsonObject; changes: string[] } {
  const config = structuredClone(existing);
  const changes: string[] = [];
  for (const [hookName, entry] of Object.entries(config)) {
    if (!object(entry)) continue;
    const removed: string[] = [];
    for (const [event, entries] of Object.entries(entry)) {
      if (!Array.isArray(entries)) continue;
      const kept = dropOurs(entries, removed, event);
      if (kept.length) entry[event] = kept; else delete entry[event];
    }
    if (!removed.length) continue;
    changes.push(...removed.map(event => `remove ${safe(event)}`));
    // Delete the entry only when it is ours and nothing but its enabled flag is left.
    if (hookName === HOOK_NAME && Object.keys(entry).every(key => key === "enabled")) delete config[hookName];
  }
  return { config, changes };
}

async function readConfig(path: string): Promise<{ config: JsonObject; text: string; mode: number }> {
  try {
    const text = await readFile(path, "utf8");
    return { config: parseConfig(text.replace(/^\uFEFF/, "")), text, mode: (await stat(path)).mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { config: {}, text: "", mode: 0o600 };
    throw error;
  }
}

async function writeConfig(path: string, before: { text: string; mode: number }, config: JsonObject): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx", mode: before.mode });
    const current = await readConfig(path);
    if (current.text !== before.text) throw new AntigravityHookError("Hook configuration changed during update; retry after the other writer finishes.");
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(() => {}); }
}

export async function installAntigravityHooks(scope: AntigravityScope, name?: string, home?: string, cwd?: string, dryRun = false): Promise<string[]> {
  if (name && !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) throw new AntigravityHookError("Name must be lowercase, start with a letter or digit, and contain at most 64 letters, digits, periods, underscores, or hyphens.");
  const path = antigravityHooksPath(scope, home, cwd);
  const before = await readConfig(path);
  const { config, changes } = mergeAntigravityHooks(before.config, name);
  if (!changes.length && !dryRun) return [`${path}: no changes`];
  if (!dryRun) await writeConfig(path, before, config);
  return [
    `${path}:${dryRun ? " dry-run, no writes" : ""}`,
    ...(changes.length ? changes.map(change => `  + ${change}`) : ["  no changes"]),
    ...(dryRun ? ["Resulting file:", changes.length || !before.text ? `${JSON.stringify(config, null, 2)}\n` : before.text] : []),
  ];
}

export async function uninstallAntigravityHooks(scope: AntigravityScope, home?: string, cwd?: string): Promise<string[]> {
  const path = antigravityHooksPath(scope, home, cwd);
  const before = await readConfig(path);
  const { config, changes } = removeAntigravityHooks(before.config);
  if (!changes.length) return [`${path}: no changes`];
  await writeConfig(path, before, config);
  return [`${path}:`, ...changes.map(change => `  - ${change}`)];
}

export async function antigravityStatus(scope: AntigravityScope, home = homedir(), cwd = process.cwd()): Promise<string[]> {
  const path = antigravityHooksPath(scope, home, cwd);
  const { config } = await readConfig(path);
  const lines: string[] = [path];
  for (const [hookName, entry] of Object.entries(config)) {
    if (!object(entry)) continue;
    for (const [event, entries] of Object.entries(entry)) {
      for (const hook of handlersOf(entries)) {
        if (isOurs(hook)) lines.push(`${safe(event)}${entry.enabled === false ? " (disabled)" : ""}${hookName === HOOK_NAME ? "" : ` [${safe(hookName)}]`}: ${safe(String((hook as JsonObject).command).slice(RUN_PREFIX.length).trim())}`);
      }
    }
  }
  let login: string;
  try { login = loadConfig().control_plane?.access_token ? "found" : "not found; run ace login"; }
  catch { login = "unknown; the ace configuration could not be read"; }
  lines.push(`ace login: ${login}`);
  lines.push("agy has no permission or notification hook event: blocked human:permission is not reported.");
  return lines;
}

// Runner ------------------------------------------------------------------------------------

export interface HookRunDeps {
  call: (tool: string, args: JsonObject) => Promise<McpResult>;
  machine?: string;
  name?: string;
  orgId?: string;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function resultText(result: McpResult): string {
  return (result.content ?? []).filter(block => block.type === "text" && block.text).map(block => block.text).join("\n");
}

function parsed(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return undefined; }
}

/** The JSON body of a tool result, from structuredContent, an acting-org wrapper, or text blocks. */
function resultBody(result: McpResult): unknown {
  let body = parsed(unwrapToolResult(result));
  // Several text blocks come back as the raw block list; join them as one document.
  if (Array.isArray(body)) body = parsed(resultText(result));
  if (object(body) && "acting_org_id" in body && "result" in body) body = parsed(body.result);
  return body;
}

/** The reason handed to the agent as its next instruction: bounded, with control and bidi characters removed. */
const MAX_REASON = 8000;
export function cleanReason(text: string): string {
  const clean = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu, "");
  return clean.length > MAX_REASON ? `${clean.slice(0, MAX_REASON)}\n[truncated]` : clean;
}

/**
 * Handles one agy hook payload and returns the exact stdout to write. PreToolUse returns the
 * empty string. Every failure resolves to the neutral reply, so a hook can never block a turn.
 */
export async function runAntigravityHook(event: string, payload: unknown, deps: HookRunDeps): Promise<string> {
  const neutral = event === "PreToolUse" ? "" : "{}";
  try {
    if (!object(payload)) return neutral;
    const own = str(payload.conversationId);
    const sessionId = str(payload.rootConversationId) ?? own;
    if (!sessionId) return neutral;
    const subagent = Boolean(str(payload.parentConversationId));
    const registration: JsonObject = {
      harness: "antigravity",
      machine: deps.machine ?? hostname(),
      harness_session_id: sessionId,
      presence_interval_s: 300,
      ...(str(payload.cwd) ? { cwd: payload.cwd } : {}),
      ...(deps.name ? { name: deps.name } : {}),
      ...(deps.orgId ? { expected_org_id: deps.orgId } : {}),
    };
    const heartbeat = (extra: JsonObject) => deps.call("session_heartbeat", { ...registration, format: "hook", ...extra });
    switch (event) {
      case "SessionStart":
        if (!subagent) await heartbeat({});
        break;
      case "PreInvocation":
        // Fires before every model call; the first one of a turn marks the session busy.
        if (!subagent && payload.invocationNum === 0) await heartbeat({ state: "busy" });
        break;
      case "PreToolUse":
      case "PostToolUse":
        await heartbeat({ state: "busy" });
        break;
      case "Stop": {
        if (subagent) break;
        // A canceled or failed turn only goes idle: nothing is claimed that agy might drop. A Stop that
        // follows our own continue also only goes idle, so a continuation is asked for once per turn.
        if (payload.terminationReason === "USER_CANCELED" || payload.terminationReason === "ERROR" || payload.continuationActive === true) {
          if (payload.fullyIdle !== false) await heartbeat({ state: "idle" });
          break;
        }
        const drained = await deps.call("session_inbox", {
          drain: true, format: "hook", harness_session_id: sessionId,
          idle_on_empty: payload.fullyIdle !== false,
          ...(deps.orgId ? { expected_org_id: deps.orgId } : {}),
        });
        // The server answers {"decision":"block","reason":...} when it claimed messages; agy
        // continues only on "continue".
        const body = resultBody(drained);
        const raw = object(body) && body.decision === "block" ? str(body.reason) : undefined;
        const reason = raw ? cleanReason(raw) : "";
        if (reason.trim()) return JSON.stringify({ decision: "continue", reason });
        break;
      }
      default:
        break;
    }
  } catch { /* fail open */ }
  return neutral;
}

async function readStdin(limit = 1_048_576): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > limit) return "";
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Wraps a tool call so a multi-organization OAuth session works from a fresh connection: each hook
 * process starts in the home organization. When a call fails, the connection's organization is
 * checked; only if it differs from the selected one is the selection restored and the call retried.
 * Any other failure is rethrown untouched, because retrying could claim a second inbox message.
 * Pass no `activeOrgId` for API-key sessions, which cannot switch organizations.
 */
export function orgAwareCall(
  client: {
    callTool: (tool: string, args: JsonObject) => Promise<McpResult>;
    identity: () => Promise<JsonObject>;
    ensureSelectedOrg: () => Promise<unknown>;
  },
  activeOrgId?: string,
): (tool: string, args: JsonObject) => Promise<McpResult> {
  let restored = false;
  return async (tool, args) => {
    try { return await client.callTool(tool, args); }
    catch (error) {
      if (!activeOrgId || restored) throw error;
      restored = true;
      let current: unknown;
      try { current = (await client.identity()).organization_id; } catch { throw error; }
      if (current === activeOrgId) throw error;
      await client.ensureSelectedOrg();
      return client.callTool(tool, args);
    }
  };
}

/** A fetch that gives up at `deadline`; once it has passed no request is started. */
export function deadlineFetch(deadline: number, base: typeof fetch = fetch): typeof fetch {
  return (input, init) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return Promise.reject(new Error("hook deadline passed"));
    return base(input, { ...init, signal: AbortSignal.timeout(remaining) });
  };
}

/** Resolves exactly once: the work's reply, or `neutral` if it fails or outlasts `budgetMs`. */
export function withinBudget(neutral: string, budgetMs: number, work: (deadline: number) => Promise<string>): Promise<string> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(neutral), budgetMs);
    work(Date.now() + budgetMs - 200).catch(() => neutral).then(output => { clearTimeout(timer); resolve(output); });
  });
}

/** Entry point for `ace hooks run`: reads the agy payload on stdin, writes the reply, exits 0. */
export async function runAntigravityHookCli(event: string, name?: string): Promise<void> {
  const known = antigravityEvents.includes(event as AntigravityEvent);
  const budget = ((known ? timeouts[event as AntigravityEvent] : 5) * 1000) - DEADLINE_MARGIN_MS;
  const neutral = event === "PreToolUse" ? "" : "{}";
  const output = await withinBudget(neutral, budget, async deadline => {
    const session = loadConfig().control_plane;
    if (!known || !session?.access_token) return neutral;
    const client = new ControlPlaneClient(session, deadlineFetch(deadline));
    let payload: unknown;
    try { payload = JSON.parse(await readStdin()); } catch { payload = undefined; }
    return runAntigravityHook(event, payload, { call: orgAwareCall(client, session.kind === "oauth" ? session.active_org_id : undefined), name, orgId: session.active_org_id });
  });
  process.stdout.write(output ? `${output}\n` : "", () => process.exit(0));
}
