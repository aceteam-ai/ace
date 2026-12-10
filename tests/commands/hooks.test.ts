import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { hooksPath, installHooks, uninstallHooks, hooksStatus, livenessHooks, mergeHooks } from "../../src/commands/hooks.js";

const roots: string[] = [];
async function root() { const path = await mkdtemp(join(tmpdir(), "ace-hooks-test-")); roots.push(path); return path; }
afterEach(async () => { for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });

describe("liveness hook installation", () => {
  it.each(["claude-code", "codex"] as const)("installs %s into a temporary home idempotently without credentials", async harness => {
    const home = await root();
    const first = await installHooks(harness, "user", undefined, home, home);
    expect(first.some(line => line.includes("UserPromptSubmit"))).toBe(true);
    const path = hooksPath(harness, "user", home, home);
    const bytes = await readFile(path, "utf8");
    const config = JSON.parse(bytes);
    expect(config.hooks.UserPromptSubmit[0].hooks[0].input.presence_interval_s).toBe(300);
    expect(config.hooks.UserPromptSubmit[0].hooks[0].input.name).toBeUndefined();
    expect(config.hooks.PostToolUse[0]).toEqual({ hooks: [{ type: "mcp_tool", server: "aceteam", tool: "session_heartbeat", input: { state: "busy", format: "hook" }, timeout: harness === "codex" ? 2 : 1.5 }] });
    expect(config.hooks.PostToolUse[1]).toMatchObject({ matcher: "mcp__aceteam__session_register", hooks: [{ type: "command", timeout: 5 }] });
    expect(config.hooks.Stop[0].hooks[0].input).toMatchObject({ drain: true, format: "hook", idle_on_empty: true });
    for (const groups of Object.values(config.hooks) as { hooks: { tool: string; input: Record<string, unknown> }[] }[][]) {
      for (const group of groups) for (const hook of group.hooks) {
        if (hook.tool === "session_heartbeat") expect(hook.input.format).toBe("hook");
      }
    }
    if (harness === "codex") {
      expect(config.hooks.SessionEnd).toBeUndefined();
      expect(config.hooks.SessionStart[0].hooks[0].command).toContain("hooks resume");
      expect(Number.isInteger(config.hooks.SessionStart[1].hooks[0].timeout)).toBe(true);
    }
    else {
      expect(config.hooks.SessionStart).toBeUndefined();
      expect(config.hooks.SessionEnd).toBeUndefined();
    }
    expect(bytes.toLowerCase()).not.toMatch(/authorization|bearer|api_key|api-key|token/);
    expect(await installHooks(harness, "user", undefined, home, home)).toEqual([`${path}: no changes`]);
    expect(await readFile(path, "utf8")).toBe(bytes);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("keeps unrelated settings and handlers while upgrading old registration and drain hooks", () => {
    const other = { type: "command", command: "echo custom" };
    const existing = { permissions: { allow: ["Read"] }, hooks: {
      UserPromptSubmit: [{ hooks: [other, { type: "mcp_tool", server: "aceteam", tool: "session_register", input: {} }] }],
      Stop: [{ hooks: [{ type: "mcp_tool", server: "aceteam", tool: "session_inbox", input: { drain: true, format: "hook" }, statusMessage: "Checking inbox" }] }],
    } };
    const merged = mergeHooks(existing, livenessHooks("claude-code", "machine"));
    expect(merged.config.permissions).toEqual(existing.permissions);
    expect(merged.config.hooks.UserPromptSubmit[0].hooks[0]).toEqual(other);
    expect(merged.config.hooks.UserPromptSubmit[0].hooks[1].tool).toBe("session_heartbeat");
    expect(merged.config.hooks.Stop[0].hooks[0].statusMessage).toBe("Checking inbox");
    expect(mergeHooks(merged.config, livenessHooks("claude-code", "machine")).changes).toEqual([]);
    expect(existing.hooks.UserPromptSubmit[0].hooks[1].tool).toBe("session_register");
  });

  it("removes obsolete Claude start and end bindings during upgrade", async () => {
    const home = await root();
    const path = hooksPath("claude-code", "user", home, home);
    const other = { type: "command", command: "echo custom" };
    await mkdir(join(home, ".claude"));
    await writeFile(path, JSON.stringify({ hooks: {
      SessionStart: [{ hooks: [other, { type: "mcp_tool", server: "aceteam", tool: "session_heartbeat", input: {} }] }],
      SessionEnd: [{ hooks: [other, { type: "mcp_tool", server: "aceteam", tool: "session_unregister", input: { harness_session_id: "${session_id}" } }] }],
    } }));
    const changes = await installHooks("claude-code", "user", undefined, home, home);
    expect(changes.some(line => line.includes("remove SessionStart session_heartbeat"))).toBe(true);
    expect(changes.some(line => line.includes("remove SessionEnd session_unregister"))).toBe(true);
    const config = JSON.parse(await readFile(path, "utf8"));
    expect(config.hooks.SessionStart).toEqual([{ hooks: [other] }]);
    expect(config.hooks.SessionEnd).toEqual([{ hooks: [other] }]);
    expect(await installHooks("claude-code", "user", undefined, home, home)).toEqual([`${path}: no changes`]);
  });

  it("registers the Claude session without installing unsupported lifecycle MCP calls", () => {
    const config = livenessHooks("claude-code", "machine", "ace-hooks-accept");
    const registration = config.hooks.UserPromptSubmit[0].hooks[0].input;
    expect(registration.harness_session_id).toBeUndefined();
    expect(registration.name).toBe("ace-hooks-accept");
    expect(config.hooks.SessionStart).toBeUndefined();
    expect(config.hooks.SessionEnd).toBeUndefined();
  });

  it("uses project scope and an explicit dedicated name only when requested", async () => {
    const home = await root(); const project = await root();
    await installHooks("claude-code", "project", "orchestrator", home, project);
    const config = JSON.parse(await readFile(hooksPath("claude-code", "project", home, project), "utf8"));
    expect(config.hooks.UserPromptSubmit[0].hooks[0].input.name).toBe("orchestrator");
    await expect(readFile(hooksPath("claude-code", "user", home, project))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("upgrades a Codex install missing completion presence without replacing unrelated hooks", async () => {
    const home = await root();
    const path = hooksPath("codex", "user", home, home);
    const previous = livenessHooks("codex", "machine");
    delete previous.hooks.PostToolUse;
    const observer = { type: "command", command: "echo custom" };
    previous.hooks.PostToolUse = [{ matcher: "Bash", hooks: [observer] }];
    await mkdir(join(home, ".codex"));
    await writeFile(path, JSON.stringify(previous));
    expect((await installHooks("codex", "user", undefined, home, home)).some(line => line.endsWith("add PostToolUse session_heartbeat"))).toBe(true);
    const installed = JSON.parse(await readFile(path, "utf8"));
    expect(installed.hooks.PostToolUse).toContainEqual({ matcher: "Bash", hooks: [observer] });
    expect(installed.hooks.PostToolUse.filter((group: { matcher?: string }) => !group.matcher)).toEqual([livenessHooks("codex").hooks.PostToolUse[0]]);
    expect(installed.hooks.PostToolUse.some((group: { matcher?: string }) => group.matcher === "mcp__aceteam__session_register")).toBe(true);
    expect(await installHooks("codex", "user", undefined, home, home)).toEqual([`${path}: no changes`]);
  });

  it("removes the obsolete Codex SessionEnd hook on upgrade", async () => {
    const home = await root();
    const path = hooksPath("codex", "user", home, home);
    const other = { type: "command", command: "echo custom" };
    await mkdir(join(home, ".codex"));
    await writeFile(path, JSON.stringify({ hooks: { SessionEnd: [{ hooks: [other, { type: "mcp_tool", server: "aceteam", tool: "session_unregister", input: {} }] }] } }));
    const changes = await installHooks("codex", "user", undefined, home, home);
    expect(changes.some(line => line.includes("remove SessionEnd session_unregister"))).toBe(true);
    expect(JSON.parse(await readFile(path, "utf8")).hooks.SessionEnd).toEqual([{ hooks: [other] }]);
  });

  it("dry-runs installation without creating a file or directory", async () => {
    const home = await root();
    const path = hooksPath("codex", "user", home, home);
    const lines = await installHooks("codex", "user", undefined, home, home, true);
    expect(lines.join("\n")).toContain("add SessionStart session_heartbeat");
    expect(lines.join("\n")).toContain('"format": "hook"');
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(home)).toEqual([]);
  });

  it("uninstalls only AceTeam MCP hooks and preserves unrelated handlers", async () => {
    const home = await root();
    const path = hooksPath("codex", "user", home, home);
    const other = { type: "command", command: "echo custom" };
    const peer = { type: "mcp_tool", server: "other", tool: "peer" };
    await mkdir(join(home, ".codex"));
    await writeFile(path, JSON.stringify({ privateSetting: "keep", hooks: {
      SessionEnd: [{ hooks: [other, { type: "mcp_tool", server: "aceteam", tool: "session_unregister" }] }],
      Stop: [{ hooks: [peer, { type: "mcp_tool", server: "aceteam", tool: "session_inbox" }] }],
    } }));
    const changes = await uninstallHooks("codex", "user", home, home);
    expect(changes.join("\n")).toContain("remove SessionEnd session_unregister");
    const remaining = JSON.parse(await readFile(path, "utf8"));
    expect(remaining.privateSetting).toBe("keep");
    expect(remaining.hooks.SessionEnd).toEqual([{ hooks: [other] }]);
    expect(remaining.hooks.Stop).toEqual([{ hooks: [peer] }]);
    expect(await uninstallHooks("codex", "user", home, home)).toEqual([`${path}: no changes`]);
  });

  it("refuses malformed config without overwriting it", async () => {
    const home = await root(); await mkdir(join(home, ".codex"));
    const path = hooksPath("codex", "user", home, home);
    for (const invalid of ["not json", '{"hooks":{"Stop":null}}', '{"hooks":[]}']) {
      await writeFile(path, invalid);
      await expect(installHooks("codex", "user", undefined, home, home)).rejects.toThrow();
      expect(await readFile(path, "utf8")).toBe(invalid);
    }
  });

  it("reports MCP and hook status without printing credentials", async () => {
    const home = await root();
    await installHooks("codex", "user", undefined, home, home);
    await writeFile(join(home, ".codex", "config.toml"), '[mcp_servers.aceteam]\nurl = "https://example.test/mcp"\nbearer_token_env_var = "PRIVATE_VALUE"\n');
    const output = (await hooksStatus("codex", "user", home, home)).join("\n");
    expect(output).toContain("aceteam MCP server: configured");
    expect(output).toContain("Stop: session_inbox");
    expect(output).toContain("PostToolUse: session_heartbeat");
    expect(output).not.toContain("PRIVATE_VALUE");
  });

  it("installs a passive permission notification observer and binds Claude session identity", () => {
    const config = livenessHooks("claude-code");
    expect(config.hooks.PermissionRequest).toBeUndefined();
    expect(config.hooks.UserPromptSubmit[0].hooks[0].input.harness_session_id).toBeUndefined();
    expect(config.hooks.SessionEnd).toBeUndefined();
    expect(config.hooks.Notification.map(group => group.matcher)).toEqual(["permission_prompt", "elicitation_dialog", "idle_prompt"]);
    expect(JSON.stringify(config)).not.toMatch(/permissionDecision|updatedInput|hookSpecificOutput/);
  });
});

describe("installed Codex parser", () => {
  it.skipIf(!(process.env.PATH ?? "").split(":").some(path => existsSync(join(path, "codex"))))("accepts completion hooks in an isolated credential-free config", async () => {
    const home = await root();
    await installHooks("codex", "user", undefined, home, home);
    await writeFile(join(home, ".codex", "config.toml"), 'model = "parser-only"\nmodel_provider = "local_parser"\n[model_providers.local_parser]\nname = "Parser only"\nbase_url = "http://127.0.0.1:9/v1"\nwire_api = "responses"\n');
    const result = spawnSync("codex", ["exec", "--skip-git-repo-check", "--json", "Parser check only"], {
      cwd: home, env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: join(home, ".codex") }, encoding: "utf8", timeout: 4000, stdio: ["ignore", "pipe", "pipe"],
    });
    expect(result.stdout, result.stderr).toContain('"type":"thread.started"');
    expect(result.stderr).not.toMatch(/Error loading hooks|invalid type|PostToolUse.*not supported/);
    expect(result.stdout, result.stderr).toContain('"type":"turn.started"');
  }, 10000);
});

describe("built CLI diagnostic boundary", () => {
  const marker = "SYNTHETIC_PRIVATE_HOOK_VALUE";
  const hostile = `${marker}\u001b[31m\n${"x".repeat(5000)}`;
  const cli = resolve("dist/index.js");
  beforeAll(() => {
    const built = spawnSync("pnpm", ["build"], { encoding: "utf8", timeout: 60000 });
    expect(built.error).toBeUndefined();
    expect(built.status, built.stderr).toBe(0);
  }, 70000);
  it("exposes dry-run and uninstall without writing during preview", async () => {
    const home = await root();
    const args = ["hooks", "install", "--harness", "codex", "--dry-run"];
    const run = (command: string[]) => spawnSync(process.env.ACE_TEST_NODE ?? process.execPath, [cli, ...command], {
      cwd: home, env: { PATH: process.env.PATH, HOME: home, NO_COLOR: "1" }, encoding: "utf8", timeout: 10000,
    });
    const preview = run(args);
    expect(preview.status, preview.stderr).toBe(0);
    expect(preview.stdout).toContain("dry-run, no writes");
    expect(preview.stdout).toContain("Resulting file:");
    expect(await readdir(home)).toEqual([]);
    expect(run(args.slice(0, -1)).status).toBe(0);
    const path = hooksPath("codex", "user", home, home);
    expect(await readFile(path, "utf8")).toContain('"format": "hook"');
    const removed = run(["hooks", "uninstall", "--harness", "codex"]);
    expect(removed.status, removed.stderr).toBe(0);
    expect(removed.stdout).toContain("remove SessionStart session_heartbeat");
    expect(JSON.parse(await readFile(path, "utf8")).hooks).toEqual({});
  });
  // The existing interactive dependency requires Node 20. Hook commands do not.
  it.skipIf(Number(process.versions.node.split(".")[0]) < 20)("preserves top-level and unrelated command help", async () => {
    const home = await root();
    for (const [args, expected] of [
      [["--help"], "workflow"],
      [["workflow", "--help"], "validate"],
      [["run", "--help"], "--input"],
    ] as const) {
      const result = spawnSync(process.execPath, [cli, ...args], {
        cwd: home, env: { PATH: process.env.PATH, HOME: home, NO_COLOR: "1" }, encoding: "utf8", timeout: 10000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain(expected);
    }
  });
  it.each(["claude-code", "codex"] as const)("installs the S2 observer with repaired S1 completion mapping through the built %s CLI", async harness => {
    const home = await root();
    const cliNode = process.env.ACE_TEST_NODE ?? process.execPath;
    const configPath = hooksPath(harness, "user", home, home);
    const invoke = (operation: string) => spawnSync(cliNode, [cli, "hooks", operation, "--harness", harness], {
      cwd: home, env: { PATH: process.env.PATH, HOME: home, NO_COLOR: "1" }, encoding: "utf8", timeout: 10000,
    });
    const installed = invoke("install");
    expect(installed.status, installed.stderr).toBe(0);
    expect(installed.stderr).toBe("");
    const bytes = await readFile(configPath, "utf8");
    const config = JSON.parse(bytes);
    expect(config.hooks.PostToolUse[0]).toEqual({
      hooks: [{ type: "mcp_tool", server: "aceteam", tool: "session_heartbeat", input: { state: "busy", format: "hook" }, timeout: harness === "codex" ? 2 : 1.5 }],
    });
    expect(config.hooks.PostToolUse[1].hooks[0].command).toContain("hooks redeem-claim");
    const status = invoke("status");
    expect(status.status, status.stderr).toBe(0);
    expect(status.stderr).toBe("");
    expect(status.stdout).toContain("PostToolUse: session_heartbeat");
    if (harness === "claude-code") {
      expect(config.hooks.PreToolUse).toEqual([{
        matcher: "AskUserQuestion", hooks: [{ type: "mcp_tool", server: "aceteam", tool: "session_heartbeat", input: { state: "blocked", blocked_on: "human:input", reason: "Waiting for an operator answer", format: "hook" }, timeout: 1.5 }],
      }]);
      expect(status.stdout).toContain("PreToolUse (AskUserQuestion): session_heartbeat");
      expect(config.hooks.Notification.map((group: { matcher: string }) => group.matcher)).toEqual(["permission_prompt", "elicitation_dialog", "idle_prompt"]);
      expect(config.hooks.PermissionRequest).toBeUndefined();
      expect(status.stdout).toContain("Notification (permission_prompt): session_heartbeat");
    } else {
      expect(config.hooks.PreToolUse).toBeUndefined();
      expect(config.hooks.PermissionRequest).toBeUndefined();
      expect(config.hooks.Notification).toBeUndefined();
    }
    expect(config.hooks.Elicitation).toBeUndefined();
    expect(config.hooks.ElicitationResult).toBeUndefined();
    expect(JSON.stringify(config)).not.toMatch(/permissionDecision|updatedInput|hookSpecificOutput|Authorization|Bearer/);
    const repeated = invoke("install");
    expect(repeated.status, repeated.stderr).toBe(0);
    expect(repeated.stdout).toContain("no changes");
    expect(await readFile(configPath, "utf8")).toBe(bytes);
    expect(await readdir(join(home, harness === "codex" ? ".codex" : ".claude"))).toEqual([harness === "codex" ? "hooks.json" : "settings.json"]);
  });
  const malformed = [
    marker,
    `{ "hooks": ${JSON.stringify(marker)}`,
    JSON.stringify({ hooks: { [hostile]: null } }),
    JSON.stringify({ hooks: { Stop: [{ matcher: { [marker]: true }, hooks: [] }] } }),
    JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "mcp_tool", server: "aceteam", tool: { [marker]: true } }] }] } }),
    JSON.stringify({ hooks: { Stop: [{ hooks: [hostile] }] } }),
  ];
  it.each(["claude-code", "codex"] as const)("rejects malformed %s config with bounded stderr, exit 1 and no writes", async harness => {
    for (const operation of ["install", "status"]) for (const bytes of malformed) {
      const home = await root();
      const path = hooksPath(harness, "user", home, home);
      await mkdir(join(home, harness === "codex" ? ".codex" : ".claude"));
      await writeFile(path, bytes, { mode: 0o640 });
      const result = spawnSync(process.env.ACE_TEST_NODE ?? process.execPath, [cli, "hooks", operation, "--harness", harness], {
        cwd: home, env: { PATH: process.env.PATH, HOME: home, NO_COLOR: "1" }, encoding: "utf8", timeout: 10000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(/^(Hook configuration is not valid JSON; the file was not changed\.|Invalid hook groups; the file was not changed\.)\n$/);
      expect(result.stderr.length).toBeLessThan(160);
      expect(result.stderr).not.toContain(marker);
      expect(result.stderr).not.toContain("\u001b");
      expect(await readFile(path, "utf8")).toBe(bytes);
      expect((await stat(path)).mode & 0o777).toBe(0o640);
      expect(await readdir(join(home, harness === "codex" ? ".codex" : ".claude"))).toEqual([harness === "codex" ? "hooks.json" : "settings.json"]);
    }
  }, 60000);

  it.each(["claude-code", "codex"] as const)("preserves custom %s bindings without displaying untrusted labels", async harness => {
    const home = await root();
    const path = hooksPath(harness, "user", home, home);
    await mkdir(join(home, harness === "codex" ? ".codex" : ".claude"));
    const config = { privateSetting: marker, hooks: {
      [hostile]: [{ matcher: hostile, hooks: [{ type: "mcp_tool", server: "aceteam", tool: hostile }] }],
    } };
    await writeFile(path, JSON.stringify(config));
    for (const operation of ["status", "install", "status", "install"]) {
      const result = spawnSync(process.env.ACE_TEST_NODE ?? process.execPath, [cli, "hooks", operation, "--harness", harness], {
        cwd: home, env: { PATH: process.env.PATH, HOME: home, NO_COLOR: "1" }, encoding: "utf8", timeout: 10000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).not.toContain(marker);
      expect(result.stdout).not.toContain("\u001b");
      expect(result.stdout.length).toBeLessThan(1800);
      if (operation === "status") expect(result.stdout).toContain("<custom event> (<custom matcher>): <custom tool>");
      const stored = JSON.parse(await readFile(path, "utf8"));
      expect(stored.privateSetting).toBe(marker);
      expect(stored.hooks[hostile]).toEqual(config.hooks[hostile]);
    }
  });
});
