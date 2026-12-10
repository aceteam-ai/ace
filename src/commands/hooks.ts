import { Command } from "commander";
import { readFile, mkdir, writeFile, rename, stat, unlink } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { proofHeader, redeemHook, resumeCodex } from "./lease-custody.js";
import { AntigravityHookError, antigravityHooksPath, antigravityStatus, installAntigravityHooks, runAntigravityHookCli, uninstallAntigravityHooks } from "./hooks-antigravity.js";

type Harness = "claude-code" | "codex" | "antigravity";
type Scope = "user" | "project";
type JsonObject = Record<string, unknown>;
type Handler = JsonObject & { type: string; server: string; tool: string; input: JsonObject; timeout: number };
type Group = JsonObject & { matcher?: string; hooks: JsonObject[] };
type HookConfig = JsonObject & { hooks: Record<string, Group[]> };
type CommandHook = JsonObject & { type: "command"; command: string; timeout: number };

class HookConfigError extends Error {}

const knownEvents = new Set(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SessionEnd", "Notification"]);
// Written by an earlier draft of this observer; removed on upgrade.
const obsoletePermissionRequestMatcher = "^(?!AskUserQuestion$).*";
const knownMatchers = new Set(["AskUserQuestion", "permission_prompt", "elicitation_dialog", "idle_prompt"]);
const knownTools = new Set(["session_heartbeat", "session_inbox", "session_unregister", "session_register"]);

function bindingLabel(event: string, group: Group, hook: JsonObject): string {
  const eventLabel = knownEvents.has(event) ? event : "<custom event>";
  const matcherLabel = group.matcher ? ` (${knownMatchers.has(group.matcher) ? group.matcher : "<custom matcher>"})` : "";
  const toolLabel = typeof hook.tool === "string" && knownTools.has(hook.tool) ? hook.tool : "<custom tool>";
  return `${eventLabel}${matcherLabel}: ${toolLabel}`;
}

export function livenessHooks(harness: Exclude<Harness, "antigravity">, machine = hostname(), name?: string, executable = executableCommand(), scope: Scope = "user"): HookConfig {
  const registration: JsonObject = {
    harness, machine, cwd: "${cwd}", permission_mode: "${permission_mode}", presence_interval_s: 300,
    ...(harness === "codex" ? { harness_session_id: "${session_id}" } : {}),
    ...(name ? { name } : {}),
  };
  const handler = (tool: string, input: JsonObject, timeout = 1.5): Handler => ({ type: "mcp_tool", server: "aceteam", tool, input: tool === "session_heartbeat" ? { ...input, format: "hook" } : input, timeout: harness === "codex" ? Math.ceil(timeout) : timeout });
  const command = (action: "redeem-claim" | "resume", timeout = 5): CommandHook => ({ type: "command", command: `${executable} hooks ${action}${action === "redeem-claim" ? ` --harness ${harness}` : ""} --scope ${scope}`, timeout });
  const group = (hook: Handler, matcher?: string): Group => ({ ...(matcher ? { matcher } : {}), hooks: [hook] });
  const commandGroup = (hook: CommandHook, matcher?: string): Group => ({ ...(matcher ? { matcher } : {}), hooks: [hook] });
  const hooks: Record<string, Group[]> = {
    UserPromptSubmit: [group(handler("session_heartbeat", { ...registration, state: "busy" }, 3))],
    PostToolUse: [group(handler("session_heartbeat", { state: "busy" })), commandGroup(command("redeem-claim"), "mcp__aceteam__session_register")],
    Stop: [group(handler("session_inbox", { drain: true, format: "hook", idle_on_empty: true, ...(harness === "codex" ? { harness_session_id: "${session_id}" } : {}) }, 10))],
  };
  if (harness === "codex") {
    hooks.SessionStart = [commandGroup(command("resume", 5)), group(handler("session_heartbeat", registration, 3))];
  } else {
    hooks.PreToolUse = [group(handler("session_heartbeat", { state: "blocked", blocked_on: "human:input", reason: "Waiting for an operator answer" }), "AskUserQuestion")];
    // Only the permission_prompt notification labels permission waits. It fires
    // for a real dialog, ordinary or sandbox network, and carries no tool identity,
    // so it asks the server to keep an open human:input block
    // (preserve_blocked_on) and declare human:permission otherwise.
    // PermissionRequest is deliberately not hooked: it would replace an open
    // question and also fires when a call is auto-denied with no dialog.
    hooks.Notification = [
      group(handler("session_heartbeat", { state: "blocked", blocked_on: "human:permission", preserve_blocked_on: ["human:input"], reason: "Waiting for operator permission" }), "permission_prompt"),
      group(handler("session_heartbeat", { state: "blocked", blocked_on: "human:input", reason: "Waiting for operator input" }), "elicitation_dialog"),
      group(handler("session_heartbeat", { state: "idle" }), "idle_prompt"),
    ];
  }
  return { hooks };
}

function object(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseConfig(text: string): HookConfig {
  let config: unknown;
  try { config = JSON.parse(text); }
  catch { throw new HookConfigError("Hook configuration is not valid JSON; the file was not changed."); }
  if (!object(config) || (config.hooks !== undefined && !object(config.hooks))) throw new HookConfigError("Hook configuration must be a JSON object with an optional hooks object.");
  const hooks = (config.hooks ?? {}) as Record<string, unknown>;
  for (const groups of Object.values(hooks)) {
    if (!Array.isArray(groups) || groups.some(group => !object(group) || (group.matcher !== undefined && typeof group.matcher !== "string") || !Array.isArray(group.hooks) || group.hooks.some(hook => !object(hook) || (hook.type === "mcp_tool" && hook.server === "aceteam" && typeof hook.tool !== "string")))) {
      throw new HookConfigError("Invalid hook groups; the file was not changed.");
    }
  }
  return { ...config, hooks: hooks as Record<string, Group[]> };
}

function managedCommand(hook: JsonObject, action?: string): boolean {
  return hook.type === "command" && typeof hook.command === "string" &&
    new RegExp(`(?:^|\\s)hooks ${action ?? "(?:redeem-claim|resume)"}(?:\\s|$)`).test(hook.command);
}

function shellQuote(value: string): string { return `'${value.replace(/'/g, "'\\''")}'`; }

function executableCommand(): string { return `${shellQuote(process.execPath)} ${shellQuote(resolve(process.argv[1] ?? "ace"))}`; }

function claudeMcpPath(scope: Scope, home = homedir(), cwd = process.cwd()): string {
  return scope === "user" ? join(home, ".claude.json") : join(cwd, ".mcp.json");
}

async function updateHeadersHelper(scope: Scope, home: string | undefined, cwd: string | undefined, command: string, remove = false, dryRun = false): Promise<string[]> {
  const path = claudeMcpPath(scope, home, cwd);
  let before: string;
  try { before = await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  let config: unknown;
  try { config = JSON.parse(before); }
  catch { throw new HookConfigError("MCP configuration is not valid JSON; the file was not changed."); }
  if (!object(config) || !object(config.mcpServers) || !object(config.mcpServers.aceteam)) return [];
  const entry = config.mcpServers.aceteam;
  if (entry.type !== "http" && entry.type !== "sse") return [];
  const previous = entry.headersHelper;
  if (typeof previous === "string" && previous !== command && !/\shooks proof-header$/.test(previous)) {
    throw new HookConfigError("AceTeam MCP server has another headersHelper; the file was not changed.");
  }
  if (remove ? previous === undefined : previous === command) return [];
  if (remove) delete entry.headersHelper;
  else entry.headersHelper = command;
  if (!dryRun) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx", mode: (await stat(path)).mode & 0o777 });
      if (await readFile(path, "utf8") !== before) throw new HookConfigError("MCP configuration changed during update; retry.");
      await rename(temporary, path);
    } finally { await unlink(temporary).catch(() => {}); }
  }
  return [`${path}: ${remove ? "remove" : "set"} aceteam headersHelper${dryRun ? " (dry-run)" : ""}`];
}

export function mergeHooks(existing: HookConfig, desired: HookConfig): { config: HookConfig; changes: string[] } {
  const config = structuredClone(existing);
  const changes: string[] = [];
  // Remove only the PermissionRequest observer this installer once wrote. Other
  // PermissionRequest hooks, including custom ones on the same matcher, stay.
  if (config.hooks.PermissionRequest && !desired.hooks.PermissionRequest) {
    config.hooks.PermissionRequest = config.hooks.PermissionRequest.flatMap(group => {
      if (group.matcher !== obsoletePermissionRequestMatcher) return [group];
      const hooks = group.hooks.filter(hook => {
        const obsolete = hook.type === "mcp_tool" && hook.server === "aceteam" && hook.tool === "session_heartbeat" && isDeepStrictEqual(hook.input, { state: "blocked", blocked_on: "human:permission", reason: "Waiting for operator permission", format: "hook" });
        if (obsolete) changes.push(`remove PermissionRequest (${obsoletePermissionRequestMatcher}) session_heartbeat`);
        return !obsolete;
      });
      return hooks.length ? [{ ...group, hooks }] : [];
    });
    if (!config.hooks.PermissionRequest.length) delete config.hooks.PermissionRequest;
  }
  if (!desired.hooks.SessionStart && config.hooks.SessionStart) {
    config.hooks.SessionStart = config.hooks.SessionStart.flatMap(group => {
      const hooks = group.hooks.filter(hook => {
        const installed = hook.type === "mcp_tool" && hook.server === "aceteam" && (hook.tool === "session_heartbeat" || hook.tool === "session_register");
        if (installed) changes.push(`remove SessionStart ${String(hook.tool)}`);
        return !installed;
      });
      return hooks.length ? [{ ...group, hooks }] : [];
    });
    if (!config.hooks.SessionStart.length) delete config.hooks.SessionStart;
  }
  if (!desired.hooks.SessionEnd && config.hooks.SessionEnd) {
    config.hooks.SessionEnd = config.hooks.SessionEnd.flatMap(group => {
      const hooks = group.hooks.filter(hook => {
        const installed = hook.type === "mcp_tool" && hook.server === "aceteam" && hook.tool === "session_unregister";
        if (installed) changes.push("remove SessionEnd session_unregister");
        return !installed;
      });
      return hooks.length ? [{ ...group, hooks }] : [];
    });
    if (!config.hooks.SessionEnd.length) delete config.hooks.SessionEnd;
  }
  for (const [event, desiredGroups] of Object.entries(desired.hooks)) {
    const groups = config.hooks[event] ??= [];
    for (const desiredGroup of desiredGroups) {
      const wanted = desiredGroup.hooks[0];
      if (wanted.type === "command" && managedCommand(wanted)) {
        let installed = false;
        const action = String(wanted.command).includes("hooks resume") ? "resume" : "redeem-claim";
        for (const group of groups) {
          if ((group.matcher ?? "") !== (desiredGroup.matcher ?? "")) continue;
          group.hooks = group.hooks.flatMap(hook => {
            if (!managedCommand(hook, action)) return [hook];
            if (installed) { changes.push(`remove duplicate ${event} ${action}`); return []; }
            installed = true;
            if (isDeepStrictEqual(hook, wanted)) return [hook];
            changes.push(`update ${event} ${action}`);
            return [structuredClone(wanted)];
          });
        }
        if (!installed) {
          groups.push(structuredClone(desiredGroup));
          changes.push(`add ${event} ${action}`);
        }
        continue;
      }
      let installed = false;
      for (const group of groups) {
        if ((group.matcher ?? "") !== (desiredGroup.matcher ?? "")) continue;
        group.hooks = group.hooks.flatMap(hook => {
          const legacyRegister = (event === "SessionStart" || event === "UserPromptSubmit") && hook.tool === "session_register" && wanted.tool === "session_heartbeat";
          if (hook.type !== "mcp_tool" || hook.server !== "aceteam" || (hook.tool !== wanted.tool && !legacyRegister)) return [hook];
          if (installed) { changes.push(`remove duplicate ${event} ${String(wanted.tool)}`); return []; }
          installed = true;
          if (Object.entries(wanted).every(([key, value]) => isDeepStrictEqual(hook[key], value))) return [hook];
          changes.push(`update ${event}${desiredGroup.matcher ? ` (${desiredGroup.matcher})` : ""} ${String(wanted.tool)}`);
          return [{ ...hook, ...wanted }];
        });
      }
      if (!installed) {
        groups.push(structuredClone(desiredGroup));
        changes.push(`add ${event}${desiredGroup.matcher ? ` (${desiredGroup.matcher})` : ""} ${String(wanted.tool)}`);
      }
    }
  }
  return { config, changes };
}

export function hooksPath(harness: Harness, scope: Scope, home = homedir(), cwd = process.cwd()): string {
  if (harness === "antigravity") return antigravityHooksPath(scope, home, cwd);
  return join(scope === "user" ? home : cwd, harness === "claude-code" ? ".claude" : ".codex", harness === "claude-code" ? "settings.json" : "hooks.json");
}

async function readConfig(path: string): Promise<{ config: HookConfig; text: string; mode: number }> {
  try {
    const text = await readFile(path, "utf8");
    return { config: parseConfig(text), text, mode: (await stat(path)).mode & 0o777 };
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { config: { hooks: {} }, text: "", mode: 0o600 };
    throw error;
  }
}

async function writeConfig(path: string, before: { text: string; mode: number }, config: HookConfig): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx", mode: before.mode });
    const current = await readConfig(path);
    if (current.text !== before.text) throw new HookConfigError("Hook configuration changed during update; retry after the other writer finishes.");
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(() => {}); }
}

export async function installHooks(harness: Harness, scope: Scope, name?: string, home?: string, cwd?: string, dryRun = false): Promise<string[]> {
  if (harness === "antigravity") return installAntigravityHooks(scope, name, home, cwd, dryRun);
  if (name && !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) throw new HookConfigError("Name must be lowercase, start with a letter or digit, and contain at most 64 letters, digits, periods, underscores, or hyphens.");
  const path = hooksPath(harness, scope, home, cwd);
  const before = await readConfig(path);
  const executable = executableCommand();
  const { config, changes } = mergeHooks(before.config, livenessHooks(harness, hostname(), name, executable, scope));
  const helperChanges = harness === "claude-code" ? await updateHeadersHelper(scope, home, cwd, `${executable} hooks proof-header`, false, dryRun) : [];
  if (!changes.length && !helperChanges.length && !dryRun) return [`${path}: no changes`];
  if (!dryRun && changes.length) await writeConfig(path, before, config);
  return [
    `${path}:${dryRun ? " dry-run, no writes" : ""}`,
    ...(changes.length ? changes.map(change => `  + ${change}`) : ["  no changes"]),
    ...helperChanges,
    ...(dryRun ? ["Resulting file:", changes.length || !before.text ? `${JSON.stringify(config, null, 2)}\n` : before.text] : []),
  ];
}

export async function uninstallHooks(harness: Harness, scope: Scope, home?: string, cwd?: string): Promise<string[]> {
  if (harness === "antigravity") return uninstallAntigravityHooks(scope, home, cwd);
  const path = hooksPath(harness, scope, home, cwd);
  const before = await readConfig(path);
  const config = structuredClone(before.config);
  const changes: string[] = [];
  for (const [event, groups] of Object.entries(config.hooks)) {
    config.hooks[event] = groups.flatMap(group => {
      const hooks = group.hooks.filter(hook => {
        if (managedCommand(hook)) {
          changes.push(`remove ${event} lease command`);
          return false;
        }
        if (hook.type !== "mcp_tool" || hook.server !== "aceteam") return true;
        const label = bindingLabel(event, group, hook);
        changes.push(`remove ${label.replace(": ", " ")}`);
        return false;
      });
      return hooks.length ? [{ ...group, hooks }] : [];
    });
    if (!config.hooks[event].length) delete config.hooks[event];
  }
  const helperChanges = harness === "claude-code" ? await updateHeadersHelper(scope, home, cwd, `${executableCommand()} hooks proof-header`, true) : [];
  if (!changes.length && !helperChanges.length) return [`${path}: no changes`];
  if (changes.length) await writeConfig(path, before, config);
  return [`${path}:`, ...changes.map(change => `  - ${change}`), ...helperChanges];
}

export async function hooksStatus(harness: Harness, scope: Scope, home = homedir(), cwd = process.cwd()): Promise<string[]> {
  if (harness === "antigravity") return antigravityStatus(scope, home, cwd);
  const path = hooksPath(harness, scope, home, cwd);
  const { config } = await readConfig(path);
  const events = Object.entries(config.hooks).flatMap(([event, groups]) => groups.flatMap(group => group.hooks.filter(hook => hook.type === "mcp_tool" && hook.server === "aceteam").map(hook => bindingLabel(event, group, hook))));
  let configured = false;
  if (harness === "codex") {
    for (const base of [home, cwd]) {
      const text = await readFile(join(base, ".codex", "config.toml"), "utf8").catch(() => "");
      configured ||= /^\s*\[\s*mcp_servers\.(?:aceteam|"aceteam"|'aceteam')\s*\]/m.test(text);
    }
  } else {
    const paths = [join(cwd, ".mcp.json"), join(home, ".claude.json")];
    for (const candidate of paths) {
      try {
        const value: unknown = JSON.parse(await readFile(candidate, "utf8"));
        if (!object(value)) continue;
        configured ||= object(value.mcpServers) && object(value.mcpServers.aceteam);
        if (object(value.projects) && object(value.projects[cwd])) {
          const project = value.projects[cwd];
          configured ||= object(project.mcpServers) && object(project.mcpServers.aceteam);
        }
      } catch { /* Status does not print credentials or configuration contents. */ }
    }
  }
  return [path, ...events, `aceteam MCP server: ${configured ? "configured" : "not found"}`, ...(harness === "codex" ? ["Codex requires hook trust review. SessionEnd MCP hooks are omitted because Codex does not support them."] : [])];
}

function harnessOption(value: string): Harness {
  if (value !== "claude-code" && value !== "codex" && value !== "antigravity") throw new Error("Harness must be claude-code, codex, or antigravity.");
  return value;
}
function leaseHarnessOption(value: string): Exclude<Harness, "antigravity"> {
  if (value !== "claude-code" && value !== "codex") throw new Error("Lease harness must be claude-code or codex.");
  return value;
}
function scopeOption(value: string): Scope {
  if (value !== "user" && value !== "project") throw new Error("Scope must be user or project.");
  return value;
}
export const hooksCommand = new Command("hooks").description("Install and inspect AceTeam harness liveness hooks");
async function hookInput(): Promise<unknown> {
  let text = "";
  for await (const chunk of process.stdin) {
    text += String(chunk);
    if (text.length > 262144) return null;
  }
  try { return JSON.parse(text); }
  catch { return null; }
}

hooksCommand.command("proof-header").description("Emit the local lease proof header for an HTTP MCP connection").action(async () => {
  const header = await proofHeader().catch(() => ({}));
  process.stdout.write(`${JSON.stringify(header)}\n`);
});
hooksCommand.command("redeem-claim").description("Store a lease claim returned by session_register")
  .option("--harness <harness>", "claude-code or codex", leaseHarnessOption, "claude-code")
  .option("--scope <scope>", "user or project", scopeOption, "user")
  .action(async (options: { harness: Exclude<Harness, "antigravity">; scope: Scope }) => {
    const output = await redeemHook(await hookInput(), { harness: options.harness, scope: options.scope }).catch(() => "");
    if (output) process.stdout.write(`${output}\n`);
  });
hooksCommand.command("resume").description("Recover a Codex lease from local custody")
  .option("--scope <scope>", "user or project", scopeOption, "user")
  .action(async (options: { scope: Scope }) => {
    await resumeCodex(await hookInput(), { scope: options.scope }).catch(() => {});
  });
for (const operation of ["install", "status", "uninstall"]) {
  const command = hooksCommand.command(operation).requiredOption("--harness <harness>", "claude-code, codex, or antigravity", harnessOption).option("--scope <scope>", "user or project", scopeOption, "user");
  if (operation === "install") command.option("--name <name>", "Dedicated launcher name; default derives each session name from its cwd").option("--dry-run", "Print planned changes and resulting file without writing");
  command.action(async (options: { harness: Harness; scope: Scope; name?: string; dryRun?: boolean }) => {
    try {
      const lines = operation === "install" ? await installHooks(options.harness, options.scope, options.name, undefined, undefined, options.dryRun) : operation === "uninstall" ? await uninstallHooks(options.harness, options.scope) : await hooksStatus(options.harness, options.scope);
      process.stdout.write(`${lines.join("\n")}\n`);
      if (operation === "install" && options.harness === "codex" && !options.dryRun) process.stdout.write("Review and trust the installed hooks in Codex. SessionEnd MCP hooks are omitted.\n");
    } catch (error) { command.error(error instanceof HookConfigError || error instanceof AntigravityHookError ? error.message : "Unable to read or update hook configuration.", { exitCode: 1, code: "ace.hooksConfigError" }); }
  });
}

hooksCommand.command("run", { hidden: true })
  .description("Handle one Antigravity hook event; reads the hook payload on stdin")
  .requiredOption("--harness <harness>", "antigravity", value => { if (value !== "antigravity") throw new Error("Only antigravity is supported."); return value; })
  .requiredOption("--event <event>", "Antigravity hook event name")
  .option("--name <name>", "Dedicated launcher name")
  .action(async (options: { event: string; name?: string }) => { await runAntigravityHookCli(options.event, options.name); });
