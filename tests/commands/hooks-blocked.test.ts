import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { hooksPath, hooksStatus, installHooks, livenessHooks, mergeHooks, uninstallHooks } from "../../src/commands/hooks.js";

const temporaryRoots: string[] = [];
async function temporaryHome() {
  const path = await mkdtemp(join(tmpdir(), "ace-blocked-hooks-"));
  temporaryRoots.push(path);
  return path;
}
afterEach(async () => {
  for (const path of temporaryRoots.splice(0)) await rm(path, { recursive: true, force: true });
});

const questionInput = {
  state: "blocked", blocked_on: "human:input", reason: "Waiting for an operator answer", format: "hook",
};

const permissionNotificationInput = {
  state: "blocked", blocked_on: "human:permission", preserve_blocked_on: ["human:input"], reason: "Waiting for operator permission", format: "hook",
};

type Block = string | null;
type HookInput = Record<string, unknown>;

// Minimal model of the session_heartbeat blocked-state contract: busy and idle
// clear the block, a blocked declaration sets it, and a human:permission
// declaration that lists human:input in preserve_blocked_on leaves an open
// human:input block in place.
function heartbeat(block: Block, input: HookInput): Block {
  if (input.state === "busy" || input.state === "idle") return null;
  if (input.state !== "blocked" || typeof input.blocked_on !== "string") return block;
  const preserve = input.preserve_blocked_on;
  if (input.blocked_on === "human:permission" && Array.isArray(preserve) && preserve.length === 1 && preserve[0] === "human:input" && block === "human:input") return block;
  return input.blocked_on;
}

// Replays harness events against the installed configuration and the model.
function replay(events: { event: string; match: string }[]): Block {
  const config = livenessHooks("claude-code", "fixture-machine");
  let block: Block = null;
  for (const { event, match } of events) {
    for (const group of config.hooks[event] ?? []) {
      if (group.matcher && !new RegExp(`^(?:${group.matcher})$`).test(match)) continue;
      for (const hook of group.hooks) {
        if (hook.tool === "session_heartbeat") block = heartbeat(block, hook.input as HookInput);
        // Stop drains the inbox and declares idle when it is empty.
        else if (hook.tool === "session_inbox" && (hook.input as HookInput).idle_on_empty) block = null;
      }
    }
  }
  return block;
}

describe("question and permission blocked-state sequences", () => {
  const question = { event: "PreToolUse", match: "AskUserQuestion" };
  const sandboxPermission = { event: "Notification", match: "permission_prompt" };

  it("a question declares human:input", () => {
    expect(replay([question])).toBe("human:input");
  });

  it("a permission notification during an open question does not clear or replace it", () => {
    expect(replay([question, sandboxPermission])).toBe("human:input");
    expect(replay([question, sandboxPermission, sandboxPermission])).toBe("human:input");
  });

  it("a notification-only sandbox network prompt declares human:permission", () => {
    expect(replay([sandboxPermission])).toBe("human:permission");
  });

  it("a permission request after a question leaves the question label", () => {
    expect(replay([question, { event: "PermissionRequest", match: "Bash" }])).toBe("human:input");
    expect(replay([question, { event: "PermissionRequest", match: "Bash" }, sandboxPermission])).toBe("human:input");
  });

  it("a permission request that is auto-denied without a dialog does not set blocked", () => {
    expect(replay([{ event: "PermissionRequest", match: "Bash" }])).toBe(null);
  });

  it("an ordinary permission dialog is labeled by its notification", () => {
    expect(replay([{ event: "PermissionRequest", match: "Bash" }, sandboxPermission])).toBe("human:permission");
  });

  it("answering clears the block, including after a permission notification", () => {
    const answered = { event: "PostToolUse", match: "AskUserQuestion" };
    expect(replay([question, answered])).toBe(null);
    expect(replay([question, sandboxPermission, answered])).toBe(null);
    expect(replay([sandboxPermission, { event: "PostToolUse", match: "WebFetch" }])).toBe(null);
    expect(replay([question, sandboxPermission, { event: "Stop", match: "" }])).toBe(null);
  });
});

describe("S2 blocked-state installer companion", () => {
  it("observes AskUserQuestion only and preserves S1 completion and notification mappings", () => {
    const config = livenessHooks("claude-code", "fixture-machine");
    expect(config.hooks.PreToolUse).toEqual([{
      matcher: "AskUserQuestion", hooks: [{ type: "mcp_tool", server: "aceteam", tool: "session_heartbeat", input: questionInput, timeout: 1.5 }],
    }]);
    expect(config.hooks.PostToolUse[0]).toEqual({
      hooks: [{ type: "mcp_tool", server: "aceteam", tool: "session_heartbeat", input: { state: "busy", format: "hook" }, timeout: 1.5 }],
    });
    expect(config.hooks.PostToolUse[1].hooks[0].command).toContain("hooks redeem-claim");
    expect(config.hooks.Notification.map(group => group.matcher)).toEqual(["permission_prompt", "elicitation_dialog", "idle_prompt"]);
    expect(config.hooks.Notification[0].hooks[0].input).toEqual(permissionNotificationInput);
    expect(config.hooks.Notification[1].hooks[0].input).toEqual({ state: "blocked", blocked_on: "human:input", reason: "Waiting for operator input", format: "hook" });
    expect(config.hooks.Stop[0].hooks[0].input).toEqual({ drain: true, format: "hook", idle_on_empty: true });
    expect(config.hooks.PermissionRequest).toBeUndefined();
    expect(config.hooks.Elicitation).toBeUndefined();
    expect(config.hooks.ElicitationResult).toBeUndefined();
    expect(JSON.stringify(config).toLowerCase()).not.toMatch(/permissiondecision|updatedinput|hookspecificoutput|authorization|bearer|api_key|api-key|token/);
  });

  it("keeps Codex declaration-only and its S1 integer timeouts unchanged", () => {
    const config = livenessHooks("codex", "fixture-machine");
    expect(Object.keys(config.hooks).sort()).toEqual(["PostToolUse", "SessionStart", "Stop", "UserPromptSubmit"]);
    expect(config.hooks.PostToolUse[0]).toEqual({
      hooks: [{ type: "mcp_tool", server: "aceteam", tool: "session_heartbeat", input: { state: "busy", format: "hook" }, timeout: 2 }],
    });
    expect(config.hooks.PostToolUse[1].hooks[0].command).toContain("hooks redeem-claim");
    expect(config.hooks.SessionEnd).toBeUndefined();
    expect(config.hooks.UserPromptSubmit[0].hooks[0].input).toMatchObject({ state: "busy", harness_session_id: "${session_id}" });
    expect(config.hooks.Stop[0].hooks[0].input).toMatchObject({ idle_on_empty: true, harness_session_id: "${session_id}" });
  });

  it("upgrades an S1 installation with only the new observer and is byte-idempotent", async () => {
    const home = await temporaryHome();
    const path = hooksPath("claude-code", "user", home, home);
    await mkdir(join(home, ".claude"));
    const s1 = livenessHooks("claude-code", hostname());
    delete s1.hooks.PreToolUse;
    await writeFile(path, JSON.stringify(s1), { mode: 0o640 });
    const before = structuredClone(s1.hooks);
    const changes = await installHooks("claude-code", "user", undefined, home, home);
    expect(changes.slice(1)).toEqual(["  + add PreToolUse (AskUserQuestion) session_heartbeat"]);
    const installedBytes = await readFile(path, "utf8");
    const installed = JSON.parse(installedBytes);
    expect(installed.hooks.PreToolUse[0].hooks[0].input).toEqual(questionInput);
    delete installed.hooks.PreToolUse;
    expect(installed.hooks).toEqual(before);
    expect((await stat(path)).mode & 0o777).toBe(0o640);
    expect(await installHooks("claude-code", "user", undefined, home, home)).toEqual([`${path}: no changes`]);
    expect(await readFile(path, "utf8")).toBe(installedBytes);
    expect(await readdir(join(home, ".claude"))).toEqual(["settings.json"]);
  });

  it("upgrades an unconditional permission notification in place and keeps neighboring hooks", () => {
    const desired = livenessHooks("claude-code", "fixture-machine");
    const prior = livenessHooks("claude-code", "fixture-machine");
    const old = { type: "mcp_tool", server: "aceteam", tool: "session_heartbeat", input: { state: "blocked", blocked_on: "human:permission", reason: "Waiting for operator permission", format: "hook" }, timeout: 1.5 };
    const custom = { type: "command", command: "notify-operator" };
    prior.hooks.Notification[0] = { matcher: "permission_prompt", hooks: [custom, old] };
    const merged = mergeHooks(prior, desired);
    expect(merged.changes).toEqual(["update Notification (permission_prompt) session_heartbeat"]);
    expect(merged.config.hooks.Notification[0].hooks[0]).toEqual(custom);
    expect(merged.config.hooks.Notification[0].hooks[1].input).toEqual(permissionNotificationInput);
    expect(mergeHooks(merged.config, desired).changes).toEqual([]);
  });

  it("removes only the PermissionRequest observer an earlier draft wrote", () => {
    const desired = livenessHooks("claude-code", "fixture-machine");
    const prior = livenessHooks("claude-code", "fixture-machine");
    const matcher = "^(?!AskUserQuestion$).*";
    const written = { type: "mcp_tool", server: "aceteam", tool: "session_heartbeat", input: { state: "blocked", blocked_on: "human:permission", reason: "Waiting for operator permission", format: "hook" }, timeout: 1.5 };
    const custom = { type: "command", command: "audit-permissions" };
    const peer = { ...written, input: { ...written.input, ref: "separate-observer" } };
    prior.hooks.PermissionRequest = [{ matcher, hooks: [custom, written, peer] }, { matcher: "Bash", hooks: [custom] }];
    const merged = mergeHooks(prior, desired);
    expect(merged.changes).toEqual([`remove PermissionRequest (${matcher}) session_heartbeat`]);
    expect(merged.config.hooks.PermissionRequest).toEqual([{ matcher, hooks: [custom, peer] }, { matcher: "Bash", hooks: [custom] }]);
    expect(mergeHooks(merged.config, desired).changes).toEqual([]);
    const only = livenessHooks("claude-code", "fixture-machine");
    only.hooks.PermissionRequest = [{ matcher, hooks: [written] }];
    expect(mergeHooks(only, desired).config.hooks.PermissionRequest).toBeUndefined();
  });

  it("upgrade from the earlier draft installs the notification once and uninstall restores user hooks", async () => {
    const home = await temporaryHome();
    const path = hooksPath("claude-code", "user", home, home);
    await mkdir(join(home, ".claude"));
    const custom = { type: "command", command: "audit-permissions" };
    const original = { theme: "dark", hooks: { PermissionRequest: [{ matcher: "Bash", hooks: [custom] }], Notification: [{ matcher: "permission_prompt", hooks: [custom] }] } };
    await writeFile(path, JSON.stringify(original));
    const draft = JSON.parse(await readFile(path, "utf8"));
    draft.hooks.PermissionRequest.unshift({ matcher: "^(?!AskUserQuestion$).*", hooks: [{ type: "mcp_tool", server: "aceteam", tool: "session_heartbeat", input: { state: "blocked", blocked_on: "human:permission", reason: "Waiting for operator permission", format: "hook" }, timeout: 1.5 }] });
    await writeFile(path, JSON.stringify(draft));
    const changes = await installHooks("claude-code", "user", undefined, home, home);
    expect(changes.join("\n")).toContain("remove PermissionRequest");
    const installed = JSON.parse(await readFile(path, "utf8"));
    expect(installed.hooks.PermissionRequest).toEqual(original.hooks.PermissionRequest);
    expect(installed.hooks.Notification[0].hooks).toEqual([custom]);
    expect(installed.hooks.Notification.filter((group: { matcher: string }) => group.matcher === "permission_prompt").flatMap((group: { hooks: { server?: string }[] }) => group.hooks).filter((hook: { server?: string }) => hook.server === "aceteam")).toHaveLength(1);
    expect(installed.theme).toBe("dark");
    const bytes = await readFile(path, "utf8");
    expect(await installHooks("claude-code", "user", undefined, home, home)).toEqual([`${path}: no changes`]);
    expect(await readFile(path, "utf8")).toBe(bytes);
    await uninstallHooks("claude-code", "user", home, home);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(original);
  });

  it("preserves neighboring custom observers while upgrading and deduplicating its own", () => {
    const custom = { type: "command", command: "custom-question-observer" };
    const otherServer = { type: "mcp_tool", server: "other", tool: "session_heartbeat", input: {} };
    const owned = { type: "mcp_tool", server: "aceteam", tool: "session_heartbeat", input: { state: "idle" }, timeout: 9, statusMessage: "Observing question" };
    const existing = { permissions: { allow: ["Read"] }, hooks: {
      PreToolUse: [{ matcher: "AskUserQuestion", hooks: [custom, owned, otherServer, { ...owned }] }, { matcher: "Bash", hooks: [custom] }],
    } };
    const before = structuredClone(existing);
    const merged = mergeHooks(existing, livenessHooks("claude-code", "fixture-machine"));
    expect(existing).toEqual(before);
    expect(merged.config.permissions).toEqual(existing.permissions);
    const question = merged.config.hooks.PreToolUse[0];
    expect(question.hooks.filter(hook => hook.server === "aceteam")).toHaveLength(1);
    expect(question.hooks).toContainEqual(custom);
    expect(question.hooks).toContainEqual(otherServer);
    expect(question.hooks[1]).toMatchObject({ input: questionInput, timeout: 1.5, statusMessage: "Observing question" });
    expect(merged.config.hooks.PreToolUse[1]).toEqual(existing.hooks.PreToolUse[1]);
    expect(mergeHooks(merged.config, livenessHooks("claude-code", "fixture-machine")).changes).toEqual([]);
  });

  it("reports the question observer and the existing completion clear in status without secrets", async () => {
    const home = await temporaryHome();
    await installHooks("claude-code", "user", undefined, home, home);
    await writeFile(join(home, ".claude.json"), JSON.stringify({ mcpServers: { aceteam: { url: "https://example.test/mcp", headers: { Authorization: "PRIVATE_STATUS_VALUE" } } } }));
    const lines = await hooksStatus("claude-code", "user", home, home);
    expect(lines).toContain("PreToolUse (AskUserQuestion): session_heartbeat");
    expect(lines).toContain("PostToolUse: session_heartbeat");
    expect(lines).toContain("Notification (permission_prompt): session_heartbeat");
    expect(lines).toContain("Notification (elicitation_dialog): session_heartbeat");
    expect(lines).toContain("aceteam MCP server: configured");
    expect(lines.join("\n")).not.toContain("PRIVATE_STATUS_VALUE");
  });

  it("confines project installation and its observer to the temporary project", async () => {
    const home = await temporaryHome();
    const project = await temporaryHome();
    await installHooks("claude-code", "project", "dedicated", home, project);
    const config = JSON.parse(await readFile(hooksPath("claude-code", "project", home, project), "utf8"));
    expect(config.hooks.PreToolUse[0].hooks[0].input).toEqual(questionInput);
    expect(config.hooks.PreToolUse[0].hooks[0].input.name).toBeUndefined();
    expect(config.hooks.UserPromptSubmit[0].hooks[0].input.name).toBe("dedicated");
    expect(await readdir(home)).toEqual([]);
  });

  it.each([
    '{"hooks":{"PreToolUse":null}}',
    '{"hooks":{"PreToolUse":[{"matcher":"AskUserQuestion","hooks":null}]}}',
    '{"hooks":{"PreToolUse":[{"matcher":"AskUserQuestion","hooks":["invalid"]}]}}',
  ])("rejects malformed observer configuration without changing bytes: %s", async invalid => {
    const home = await temporaryHome();
    await mkdir(join(home, ".claude"));
    const path = hooksPath("claude-code", "user", home, home);
    await writeFile(path, invalid);
    await expect(installHooks("claude-code", "user", undefined, home, home)).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe(invalid);
    expect(await readdir(join(home, ".claude"))).toEqual(["settings.json"]);
  });
});
