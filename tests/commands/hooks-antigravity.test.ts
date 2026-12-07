import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { hooksPath, installHooks, uninstallHooks, hooksStatus } from "../../src/commands/hooks.js";
import { antigravityEvents, antigravityHooks, cleanReason, deadlineFetch, mergeAntigravityHooks, orgAwareCall, removeAntigravityHooks, runAntigravityHook, withinBudget, RUN_PREFIX } from "../../src/commands/hooks-antigravity.js";

const configState = vi.hoisted(() => ({ broken: false }));
vi.mock("../../src/utils/config.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/utils/config.js")>();
  return { ...actual, loadConfig: () => { if (configState.broken) throw new Error("bad yaml"); return actual.loadConfig(); } };
});

const roots: string[] = [];
async function root() { const path = await mkdtemp(join(tmpdir(), "ace-agy-hooks-test-")); roots.push(path); return path; }
afterEach(async () => { for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });

// Shapes captured from agy 1.5.25 with identifiers replaced.
const common = {
  conversationId: "11111111-1111-4111-8111-111111111111",
  rootConversationId: "11111111-1111-4111-8111-111111111111",
  cwd: "/work/repo", workspacePaths: ["/work/repo"], modelName: "model-x", lastUserInput: "do the thing",
  transcriptPath: "/data/transcript.jsonl", artifactDirectoryPath: "/data/artifacts",
};
const payloads = {
  SessionStart: { ...common, hookEventName: "SessionStart" },
  PreInvocation: { ...common, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 1 },
  PreToolUse: { ...common, hookEventName: "PreToolUse", stepIdx: 2, toolCall: { id: "call_1", name: "read_file", args: { Path: "/work/repo/a" } } },
  PostToolUse: { ...common, hookEventName: "PostToolUse", stepIdx: 2, toolCall: { id: "call_1", name: "read_file", args: {} } },
  Stop: { ...common, hookEventName: "Stop", executionNum: 0, terminationReason: "NO_TOOL_CALL", fullyIdle: true, continuationActive: false, error: "" },
};

const userHooks = {
  "my-linter": { PostToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "./lint.sh", timeout: 10 }] }] },
  "guard": { enabled: false, PreToolUse: [{ matcher: "*", hooks: [{ command: "./guard.sh" }] }], Stop: [{ type: "command", command: "./stop.sh" }] },
};

describe("antigravity hook config generation", () => {
  it("emits command handlers only, grouped for tool events and flat otherwise, without credentials", () => {
    const hooks = antigravityHooks();
    expect(Object.keys(hooks)).toEqual([...antigravityEvents]);
    for (const event of antigravityEvents) {
      const handlers = (event === "PreToolUse" || event === "PostToolUse")
        ? (hooks[event] as { matcher: string; hooks: unknown[] }[]).flatMap(group => { expect(group.matcher).toBe("*"); return group.hooks; })
        : hooks[event];
      expect(handlers).toHaveLength(1);
      const [hook] = handlers as { type: string; command: string; timeout: number }[];
      expect(hook.type).toBe("command");
      expect(hook.command.startsWith(`${RUN_PREFIX} --event ${event}`)).toBe(true);
      expect(Number.isInteger(hook.timeout)).toBe(true);
    }
    expect(JSON.stringify(hooks).toLowerCase()).not.toMatch(/authorization|bearer|api_key|api-key|token|secret/);
  });

  it("discards PreToolUse stdout because agy reads any output there as a decision", () => {
    const preTool = JSON.stringify(antigravityHooks().PreToolUse);
    expect(preTool).toContain(">/dev/null");
    expect(JSON.stringify(antigravityHooks().PostToolUse)).not.toContain("/dev/null");
  });

  it("keeps handler timeouts shorter than agy's 30 second default and the Stop drain longest", () => {
    const timeout = (event: string) => JSON.stringify((antigravityHooks() as Record<string, unknown>)[event]).match(/"timeout":(\d+)/)![1];
    for (const event of antigravityEvents) expect(Number(timeout(event))).toBeLessThan(30);
    expect(Number(timeout("Stop"))).toBeGreaterThan(Number(timeout("PostToolUse")));
  });

  it("adds a dedicated launcher name to every command", () => {
    const text = JSON.stringify(antigravityHooks("lane-a"));
    expect(text.match(/--name lane-a/g)).toHaveLength(antigravityEvents.length);
  });

  it("does not hook events agy lacks", () => {
    expect(antigravityEvents).not.toContain("Notification");
    expect(antigravityEvents).not.toContain("UserPromptSubmit");
    expect(JSON.stringify(antigravityHooks())).not.toMatch(/human:permission/);
  });
});

describe("antigravity hook installation", () => {
  it("writes user and project paths agy reads", async () => {
    const home = await root();
    expect(hooksPath("antigravity", "user", home, "/proj")).toBe(join(home, ".gemini", "config", "hooks.json"));
    expect(hooksPath("antigravity", "project", home, "/proj")).toBe(join("/proj", ".agents", "hooks.json"));
  });

  it("installs into a fresh home idempotently with private permissions", async () => {
    const home = await root();
    const first = await installHooks("antigravity", "user", undefined, home, home);
    for (const event of antigravityEvents) expect(first.some(line => line.includes(`+ add ${event}`))).toBe(true);
    const path = hooksPath("antigravity", "user", home, home);
    const bytes = await readFile(path, "utf8");
    expect(JSON.parse(bytes)).toEqual({ aceteam: antigravityHooks() });
    expect(await installHooks("antigravity", "user", undefined, home, home)).toEqual([`${path}: no changes`]);
    expect(await readFile(path, "utf8")).toBe(bytes);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("merges in place, keeps every user hook, and uninstall restores the original file", async () => {
    const home = await root();
    const path = hooksPath("antigravity", "user", home, home);
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    const original = `${JSON.stringify(userHooks, null, 2)}\n`;
    await writeFile(path, original, { mode: 0o640 });
    await installHooks("antigravity", "user", undefined, home, home);
    const installed = JSON.parse(await readFile(path, "utf8"));
    expect(installed["my-linter"]).toEqual(userHooks["my-linter"]);
    expect(installed.guard).toEqual(userHooks.guard);
    expect(installed.aceteam).toEqual(antigravityHooks());
    expect((await stat(path)).mode & 0o777).toBe(0o640);
    const removed = await uninstallHooks("antigravity", "user", home, home);
    for (const event of antigravityEvents) expect(removed).toContain(`  - remove ${event}`);
    expect(await readFile(path, "utf8")).toBe(original);
    expect(await uninstallHooks("antigravity", "user", home, home)).toEqual([`${path}: no changes`]);
  });

  it("upgrades an older install in place and keeps handlers a user added to the aceteam entry", async () => {
    const stale = { type: "command", command: `${RUN_PREFIX} --event PostToolUse`, timeout: 99 };
    const extra = { type: "command", command: "./mine.sh" };
    const retired = { type: "command", command: `${RUN_PREFIX} --event PostInvocation`, timeout: 5 };
    const existing = { ...userHooks, aceteam: { enabled: true, PostToolUse: [{ matcher: "*", hooks: [stale, extra] }], PostInvocation: [retired] } };
    const { config, changes } = mergeAntigravityHooks(existing);
    expect(changes).toContain("update PostToolUse");
    expect(changes).toContain("remove PostInvocation");
    expect(changes).toContain("add Stop");
    const entry = config.aceteam as Record<string, unknown>;
    expect(entry.enabled).toBe(true);
    expect(entry.PostInvocation).toBeUndefined();
    expect(JSON.stringify(entry.PostToolUse)).toContain("./mine.sh");
    expect(JSON.stringify(entry.PostToolUse)).not.toContain('"timeout":99');
    expect(mergeAntigravityHooks(config).changes).toEqual([]);
    expect(config["my-linter"]).toEqual(userHooks["my-linter"]);
  });

  it("removes our handlers wherever they sit and leaves a user's disabled hook alone", async () => {
    const home = await root();
    const path = hooksPath("antigravity", "project", home, home);
    await mkdir(join(home, ".agents"), { recursive: true });
    const moved = { ...userHooks, guard: { ...userHooks.guard, Stop: [...userHooks.guard.Stop, { type: "command", command: `${RUN_PREFIX} --event Stop`, timeout: 15 }] } };
    await writeFile(path, JSON.stringify(moved));
    await uninstallHooks("antigravity", "project", home, home);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(userHooks);
  });

  it("dry-run prints the resulting file and writes nothing", async () => {
    const home = await root();
    const lines = await installHooks("antigravity", "user", "lane-a", home, home, true);
    expect(lines[0]).toContain("dry-run, no writes");
    expect(lines.join("\n")).toContain("--name lane-a");
    await expect(readFile(hooksPath("antigravity", "user", home, home))).rejects.toThrow();
  });

  it("rejects invalid JSON and unsafe names without changing the file", async () => {
    const home = await root();
    const path = hooksPath("antigravity", "user", home, home);
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await writeFile(path, "{ nope");
    await expect(installHooks("antigravity", "user", undefined, home, home)).rejects.toThrow(/not valid JSON/);
    expect(await readFile(path, "utf8")).toBe("{ nope");
    await expect(installHooks("antigravity", "user", "x; rm -rf /", home, home)).rejects.toThrow(/Name must be/);
  });

  it("reads a file saved with a byte order mark", async () => {
    const home = await root();
    const path = hooksPath("antigravity", "user", home, home);
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await writeFile(path, `\uFEFF${JSON.stringify(userHooks)}`);
    await installHooks("antigravity", "user", undefined, home, home);
    expect(JSON.parse(await readFile(path, "utf8"))["my-linter"]).toEqual(userHooks["my-linter"]);
  });

  it("does not treat a command that only shares our prefix as ours", async () => {
    const custom = { type: "command", command: `${RUN_PREFIX}-custom --event Stop`, timeout: 9 };
    const existing = { mine: { Stop: [custom] } };
    expect(removeAntigravityHooks(existing)).toEqual({ config: existing, changes: [] });
    const { config } = mergeAntigravityHooks({ aceteam: { Stop: [custom] } });
    expect(JSON.stringify((config.aceteam as Record<string, unknown>).Stop)).toContain(`${RUN_PREFIX}-custom`);
    expect(((config.aceteam as Record<string, unknown>).Stop as unknown[])).toHaveLength(2);
  });

  it("upgrades a handler that sits outside agy's matcher group or under the wrong matcher", async () => {
    const flat = { type: "command", command: `${RUN_PREFIX} --event PreToolUse >/dev/null`, timeout: 5 };
    const ungrouped = mergeAntigravityHooks({ aceteam: { PreToolUse: [flat] } });
    expect(ungrouped.changes).toContain("update PreToolUse");
    expect((ungrouped.config.aceteam as Record<string, unknown>).PreToolUse).toEqual(antigravityHooks().PreToolUse);
    const narrow = mergeAntigravityHooks({ aceteam: { PostToolUse: [{ matcher: "run_command", hooks: antigravityHooks().PostToolUse.flatMap(group => (group as { hooks: unknown[] }).hooks) }] } });
    expect(narrow.changes).toContain("update PostToolUse");
    expect(mergeAntigravityHooks(ungrouped.config).changes).toEqual([]);
  });

  it("refuses to overwrite an aceteam entry or event list of the wrong type", async () => {
    expect(() => mergeAntigravityHooks({ aceteam: "mine" })).toThrow(/not an object/);
    expect(() => mergeAntigravityHooks({ aceteam: [] })).toThrow(/not an object/);
    expect(() => mergeAntigravityHooks({ aceteam: { Stop: { type: "command" } } })).toThrow(/aceteam\.Stop/);
    const home = await root();
    const path = hooksPath("antigravity", "user", home, home);
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await writeFile(path, '{"aceteam":"mine"}');
    await expect(installHooks("antigravity", "user", undefined, home, home)).rejects.toThrow(/not changed/);
    expect(await readFile(path, "utf8")).toBe('{"aceteam":"mine"}');
  });

  it("keeps a user's entry that is left with only an enabled flag", async () => {
    const ours = { type: "command", command: `${RUN_PREFIX} --event Stop`, timeout: 15 };
    const { config } = removeAntigravityHooks({ copy: { enabled: true, Stop: [ours] }, aceteam: { enabled: true, Stop: [ours] } });
    expect(config).toEqual({ copy: { enabled: true } });
  });

  it("prints no control characters from an untrusted hooks file in status or uninstall", async () => {
    const home = await root();
    const path = hooksPath("antigravity", "project", home, home);
    await mkdir(join(home, ".agents"), { recursive: true });
    const evil = { type: "command", command: `${RUN_PREFIX} --event X\u001b[31m${"a".repeat(500)}`, timeout: 5 };
    await writeFile(path, JSON.stringify({ "bad\u001b[2Jname": { "Ev\u001b]0;t\u0007il": [evil] } }));
    const status = (await hooksStatus("antigravity", "project", home, home)).slice(1).join("\n");
    // eslint-disable-next-line no-control-regex
    expect(status).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f]/);
    expect(status.length).toBeLessThan(600);
    const removed = (await uninstallHooks("antigravity", "project", home, home)).join("\n");
    // eslint-disable-next-line no-control-regex
    expect(removed).not.toMatch(/\u001b|\u0007/);
  });

  it("still reports status when the ace configuration cannot be read", async () => {
    const home = await root();
    configState.broken = true;
    try {
      const lines = (await hooksStatus("antigravity", "user", home, home)).join("\n");
      expect(lines).toContain("ace login: unknown");
    } finally { configState.broken = false; }
  });

  it("reports the install in status", async () => {
    const home = await root();
    await installHooks("antigravity", "user", undefined, home, home);
    const lines = (await hooksStatus("antigravity", "user", home, home)).join("\n");
    for (const event of antigravityEvents) expect(lines).toContain(`${event}: --event ${event}`);
    expect(lines).toMatch(/ace login: (found|not found)/);
    expect(lines).toContain("no permission or notification hook event");
    expect(lines).not.toMatch(/access_token|bearer/i);
  });
});

describe("antigravity event mapping through the runner", () => {
  function recorder(reply: (tool: string) => unknown = () => ({})) {
    const calls: { tool: string; args: Record<string, unknown> }[] = [];
    const call = async (tool: string, args: Record<string, unknown>) => {
      calls.push({ tool, args });
      return { content: [{ type: "text", text: JSON.stringify(reply(tool)) }] };
    };
    return { calls, deps: { call, machine: "host-a", orgId: "org-1" } };
  }

  it("registers on SessionStart without a state", async () => {
    const { calls, deps } = recorder();
    expect(await runAntigravityHook("SessionStart", payloads.SessionStart, deps)).toBe("{}");
    expect(calls).toEqual([{ tool: "session_heartbeat", args: { harness: "antigravity", machine: "host-a", harness_session_id: common.conversationId, presence_interval_s: 300, cwd: "/work/repo", expected_org_id: "org-1", format: "hook" } }]);
  });

  it("marks busy on the first invocation of a turn only", async () => {
    const { calls, deps } = recorder();
    await runAntigravityHook("PreInvocation", payloads.PreInvocation, deps);
    await runAntigravityHook("PreInvocation", { ...payloads.PreInvocation, invocationNum: 1 }, deps);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toMatchObject({ state: "busy", harness: "antigravity" });
  });

  it("marks busy around tools and answers PreToolUse with no bytes", async () => {
    const { calls, deps } = recorder();
    expect(await runAntigravityHook("PreToolUse", payloads.PreToolUse, deps)).toBe("");
    expect(await runAntigravityHook("PostToolUse", payloads.PostToolUse, deps)).toBe("{}");
    expect(calls.map(call => call.args.state)).toEqual(["busy", "busy"]);
  });

  it("reports subagent tool use on the root session and ignores subagent turn boundaries", async () => {
    const { calls, deps } = recorder();
    const sub = { ...payloads.PostToolUse, conversationId: "22222222-2222-4222-8222-222222222222", parentConversationId: common.conversationId };
    await runAntigravityHook("PostToolUse", sub, deps);
    await runAntigravityHook("Stop", { ...payloads.Stop, conversationId: sub.conversationId, parentConversationId: common.conversationId }, deps);
    await runAntigravityHook("PreInvocation", { ...payloads.PreInvocation, conversationId: sub.conversationId, parentConversationId: common.conversationId }, deps);
    expect(calls).toHaveLength(1);
    expect(calls[0].args.harness_session_id).toBe(common.conversationId);
  });

  it("drains the inbox on Stop and idles when it is empty", async () => {
    const { calls, deps } = recorder(() => ({}));
    expect(await runAntigravityHook("Stop", payloads.Stop, deps)).toBe("{}");
    expect(calls).toEqual([{ tool: "session_inbox", args: { drain: true, format: "hook", harness_session_id: common.conversationId, idle_on_empty: true, expected_org_id: "org-1" } }]);
  });

  it("does not claim idle when background work is still running", async () => {
    const { calls, deps } = recorder();
    await runAntigravityHook("Stop", { ...payloads.Stop, fullyIdle: false }, deps);
    expect(calls[0].args.idle_on_empty).toBe(false);
  });

  it("turns a claimed message into agy's continue decision", async () => {
    const { deps } = recorder(() => ({ decision: "block", reason: "<message>next task</message>" }));
    expect(JSON.parse(await runAntigravityHook("Stop", payloads.Stop, deps))).toEqual({ decision: "continue", reason: "<message>next task</message>" });
  });

  it("reads the claimed message from structuredContent and from an acting-org wrapper", async () => {
    const block = { decision: "block", reason: "queued work" };
    const expected = { decision: "continue", reason: "queued work" };
    const structured = { call: async () => ({ content: [], structuredContent: block }) };
    expect(JSON.parse(await runAntigravityHook("Stop", payloads.Stop, structured))).toEqual(expected);
    const wrapped = { call: async () => ({ content: [], structuredContent: { acting_org_id: "org-1", result: JSON.stringify(block) } }) };
    expect(JSON.parse(await runAntigravityHook("Stop", payloads.Stop, wrapped))).toEqual(expected);
    const wrappedObject = { call: async () => ({ content: [], structuredContent: { acting_org_id: "org-1", result: block } }) };
    expect(JSON.parse(await runAntigravityHook("Stop", payloads.Stop, wrappedObject))).toEqual(expected);
    const wrappedText = { call: async () => ({ content: [{ type: "text", text: JSON.stringify({ acting_org_id: "org-1", result: block }) }] }) };
    expect(JSON.parse(await runAntigravityHook("Stop", payloads.Stop, wrappedText))).toEqual(expected);
    const split = { call: async () => ({ content: [{ type: "text", text: '{"decision":"block",' }, { type: "text", text: '"reason":"queued work"}' }] }) };
    expect(JSON.parse(await runAntigravityHook("Stop", payloads.Stop, split))).toEqual(expected);
  });

  it("bounds the continue reason and strips control and bidi characters", async () => {
    const { deps } = recorder(() => ({ decision: "block", reason: `a\u001b[31mb\u202Ec\u0000d\nline2\ttab${"x".repeat(20000)}` }));
    const reply = JSON.parse(await runAntigravityHook("Stop", payloads.Stop, deps));
    expect(reply.decision).toBe("continue");
    expect(reply.reason.startsWith("a[31mbcd\nline2\ttab")).toBe(true);
    expect(reply.reason).not.toMatch(/[\u001b\u202e\u0000]/);
    expect(reply.reason.length).toBeLessThan(8100);
    expect(reply.reason.endsWith("[truncated]")).toBe(true);
    expect(cleanReason("short")).toBe("short");
    expect(cleanReason("a\u{e0041}\u{e007f}b")).toBe("ab");
    const { deps: blank } = recorder(() => ({ decision: "block", reason: "\u202e\u200b" }));
    expect(await runAntigravityHook("Stop", payloads.Stop, blank)).toBe("{}");
  });

  it("does not continue again while a continuation is active, and only idles", async () => {
    const { calls, deps } = recorder(() => ({ decision: "block", reason: "more" }));
    expect(await runAntigravityHook("Stop", { ...payloads.Stop, continuationActive: true }, deps)).toBe("{}");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ tool: "session_heartbeat", args: { state: "idle" } });
    const busy = recorder();
    await runAntigravityHook("Stop", { ...payloads.Stop, continuationActive: true, fullyIdle: false }, busy.deps);
    expect(busy.calls).toHaveLength(0);
  });

  it("leaves queued messages alone when the turn ended in an error", async () => {
    const { calls, deps } = recorder(() => ({ decision: "block", reason: "x" }));
    expect(await runAntigravityHook("Stop", { ...payloads.Stop, terminationReason: "ERROR", error: "boom" }, deps)).toBe("{}");
    expect(calls.map(call => call.tool)).toEqual(["session_heartbeat"]);
  });

  it("respects a user cancel by idling without draining", async () => {
    const { calls, deps } = recorder(() => ({ decision: "block", reason: "x" }));
    expect(await runAntigravityHook("Stop", { ...payloads.Stop, terminationReason: "USER_CANCELED" }, deps)).toBe("{}");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ tool: "session_heartbeat", args: { state: "idle" } });
  });

  it("fails open on service errors, bad payloads and unknown events", async () => {
    const failing = { call: async () => { throw new Error("down"); }, machine: "h" };
    expect(await runAntigravityHook("PreToolUse", payloads.PreToolUse, failing)).toBe("");
    for (const event of ["SessionStart", "PostToolUse", "Stop"]) expect(await runAntigravityHook(event, (payloads as Record<string, unknown>)[event], failing)).toBe("{}");
    const { calls, deps } = recorder();
    expect(await runAntigravityHook("Stop", "nonsense", deps)).toBe("{}");
    expect(await runAntigravityHook("Stop", { cwd: "/x" }, deps)).toBe("{}");
    expect(await runAntigravityHook("PostInvocation", payloads.PostToolUse, deps)).toBe("{}");
    expect(calls).toHaveLength(0);
  });

  it("omits the working directory and org precondition when agy sends none", async () => {
    const { calls } = recorder();
    await runAntigravityHook("PostToolUse", { conversationId: "c" }, { call: async (tool, args) => { calls.push({ tool, args }); return {}; } });
    expect(calls[0].args).not.toHaveProperty("cwd");
    expect(calls[0].args).not.toHaveProperty("expected_org_id");
  });
});

describe("hook call plumbing", () => {
  const ok = { content: [{ type: "text", text: "{}" }] };

  const orgClient = (current: { org: string }, calls: string[], failure: () => Error | undefined = () => (current.org !== "work" ? new Error("organization mismatch") : undefined)) => ({
    callTool: async (tool: string) => { calls.push(tool); const failed = failure(); if (failed) throw failed; return ok; },
    identity: async () => { calls.push("identity"); return { organization_id: current.org }; },
    ensureSelectedOrg: async () => { calls.push("ensureSelectedOrg"); current.org = "work"; return {}; },
  });

  it("restores the selected organization once when the connection is in a different org", async () => {
    const calls: string[] = [];
    const client = orgClient({ org: "home" }, calls);
    expect(await orgAwareCall(client, "work")("session_heartbeat", {})).toBe(ok);
    expect(calls).toEqual(["session_heartbeat", "identity", "ensureSelectedOrg", "session_heartbeat"]);
  });

  it("does not retry a failure that happened in the selected organization", async () => {
    for (const message of ["Could not reach the control plane.", "Control-plane request failed (HTTP 503).", "Tool session_inbox failed."]) {
      const calls: string[] = [];
      const client = orgClient({ org: "work" }, calls, () => new Error(message));
      await expect(orgAwareCall(client, "work")("session_inbox", { drain: true })).rejects.toThrow(message);
      expect(calls).toEqual(["session_inbox", "identity"]);
    }
  });

  it("rethrows the original failure when the organization check itself fails", async () => {
    const calls: string[] = [];
    const client = { ...orgClient({ org: "home" }, calls), identity: async () => { throw new Error("whoami down"); } };
    await expect(orgAwareCall(client, "work")("session_inbox", {})).rejects.toThrow("organization mismatch");
    expect(calls).toEqual(["session_inbox"]);
  });

  it("makes no extra request on success, without a selected org, or after one restore", async () => {
    const calls: string[] = [];
    const good = orgClient({ org: "work" }, calls);
    await orgAwareCall(good, "work")("t", {});
    expect(calls).toEqual(["t"]);
    calls.length = 0;
    const down = orgClient({ org: "work" }, calls, () => new Error("down"));
    await expect(orgAwareCall(down, undefined)("t", {})).rejects.toThrow("down");
    expect(calls).toEqual(["t"]);
    calls.length = 0;
    const call = orgAwareCall(down, "work");
    await expect(call("t", {})).rejects.toThrow("down");
    await expect(call("t", {})).rejects.toThrow("down");
    expect(calls).toEqual(["t", "identity", "t"]);
  });

  it("resolves once with the neutral reply when the work hangs, and never twice when it races the deadline", async () => {
    expect(await withinBudget("{}", 40, () => new Promise<string>(() => {}))).toBe("{}");
    expect(await withinBudget("{}", 40, async () => { throw new Error("x"); })).toBe("{}");
    expect(await withinBudget("{}", 200, async () => '{"a":1}')).toBe('{"a":1}');
    const late = await withinBudget("{}", 30, () => new Promise<string>(done => setTimeout(() => done('{"late":true}'), 30)));
    expect(["{}", '{"late":true}']).toContain(late);
  });

  it("starts no request once the deadline has passed and aborts a hung one at the deadline", async () => {
    const base = vi.fn(async (_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))));
    await expect(deadlineFetch(Date.now() - 1, base as unknown as typeof fetch)("http://x")).rejects.toThrow(/deadline/);
    expect(base).not.toHaveBeenCalled();
    const started = Date.now();
    await expect(deadlineFetch(Date.now() + 60, base as unknown as typeof fetch)("http://x")).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(500);
    expect(base).toHaveBeenCalledTimes(1);
  });
});

describe("built CLI runner against a local control plane", () => {
  // Build privately: another test file runs `pnpm build`, which cleans dist while this one runs.
  const outDir = resolve("node_modules/.cache/ace-agy-hooks-test");
  const cli = join(outDir, "index.js");
  let server: Server;
  let port = 0;
  const seen: { name?: string; args?: Record<string, unknown>; auth?: string }[] = [];
  let inbox: unknown = {};
  beforeAll(async () => {
    const built = spawnSync("pnpm", ["exec", "tsup", "--no-config", "src/index.ts", "--format", "esm", "--target", "node18", "--out-dir", outDir, "--clean"], { encoding: "utf8", timeout: 60000 });
    expect(built.status, built.stderr).toBe(0);
    // Node looks for a package scope only outside node_modules, so without this marker Node 18 loads the ESM output as CommonJS.
    await writeFile(join(outDir, "package.json"), '{"type":"module"}\n');
    server = createServer((request, response) => {
      let body = "";
      request.on("data", chunk => { body += chunk; });
      request.on("end", () => {
        const rpc = body ? JSON.parse(body) : {};
        const reply = (result: unknown) => { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result })); };
        if (rpc.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: {} });
        if (rpc.method === "tools/call") {
          seen.push({ name: rpc.params.name, args: rpc.params.arguments, auth: request.headers.authorization });
          return reply({ content: [{ type: "text", text: JSON.stringify(rpc.params.name === "session_inbox" ? inbox : {}) }] });
        }
        response.statusCode = 202; response.end();
      });
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    port = (server.address() as { port: number }).port;
  }, 70000);
  afterEach(() => { seen.length = 0; inbox = {}; });
  const closeServer = () => new Promise<void>(done => { if (!server.listening) return done(); server.close(() => done()); });
  afterAll(closeServer);

  async function home(login: boolean) {
    const dir = await root();
    const configDir = join(dir, ".ace");
    await mkdir(configDir, { recursive: true });
    if (login) await writeFile(join(configDir, "config.yaml"), `control_plane:\n  kind: api_key\n  mcp_url: http://127.0.0.1:${port}/mcp\n  access_token: test-value\n  active_org_id: org-1\n`);
    return { dir, configDir };
  }
  function run(env: { dir: string; configDir: string }, event: string, payload: unknown): Promise<{ stdout: string; status: number | null; ms: number }> {
    return new Promise(done => {
      const started = Date.now();
      const child = spawn(process.execPath, [cli, "hooks", "run", "--harness", "antigravity", "--event", event], { cwd: env.dir, env: { PATH: process.env.PATH, HOME: env.dir, ACE_CONFIG_DIR: env.configDir }, stdio: ["pipe", "pipe", "ignore"] });
      let stdout = "";
      child.stdout.on("data", chunk => { stdout += chunk; });
      child.on("close", status => done({ stdout, status, ms: Date.now() - started }));
      child.stdin.end(JSON.stringify(payload));
    });
  }

  it("sends a busy heartbeat with the stored login and prints the neutral reply", async () => {
    const result = await run(await home(true), "PostToolUse", payloads.PostToolUse);
    expect(result).toMatchObject({ stdout: "{}\n", status: 0 });
    expect(seen).toHaveLength(1);
    expect(seen[0].name).toBe("session_heartbeat");
    expect(seen[0].auth).toBe("Bearer test-value");
    expect(seen[0].args).toMatchObject({ harness: "antigravity", harness_session_id: common.conversationId, state: "busy", cwd: "/work/repo", expected_org_id: "org-1" });
  });

  it("prints nothing for PreToolUse", async () => {
    const result = await run(await home(true), "PreToolUse", payloads.PreToolUse);
    expect(result).toMatchObject({ stdout: "", status: 0 });
    expect(seen[0].args).toMatchObject({ state: "busy" });
  });

  it("returns the next queued work item from Stop in agy's format", async () => {
    inbox = { decision: "block", reason: "<message>queued</message>" };
    const result = await run(await home(true), "Stop", payloads.Stop);
    expect(JSON.parse(result.stdout)).toEqual({ decision: "continue", reason: "<message>queued</message>" });
    expect(seen[0].name).toBe("session_inbox");
  });

  it("fails open without a login and stays quiet on a dead control plane", async () => {
    expect(await run(await home(false), "Stop", payloads.Stop)).toMatchObject({ stdout: "{}\n", status: 0 });
    expect(await run(await home(false), "PreToolUse", payloads.PreToolUse)).toMatchObject({ stdout: "", status: 0 });
    expect(seen).toHaveLength(0);
    await closeServer();
    const dead = await run(await home(true), "PostToolUse", payloads.PostToolUse);
    expect(dead).toMatchObject({ stdout: "{}\n", status: 0 });
    expect(dead.ms).toBeLessThan(5000);
  }, 15000);
});

const agy = spawnSync("agy", ["--version"], { encoding: "utf8", timeout: 5000 });
describe.skipIf(agy.status !== 0)("installed agy", () => {
  it("parses and lists the generated project hooks without running a model turn", async () => {
    const project = await root();
    await installHooks("antigravity", "project", "lane-a", project, project);
    const listed = spawnSync("agy", ["-p", "/hooks"], { cwd: project, encoding: "utf8", timeout: 30000 });
    expect(listed.status, listed.stderr).toBe(0);
    for (const event of antigravityEvents) expect(listed.stdout).toMatch(new RegExp(`aceteam\\tenabled\\t${event}\\t`));
    expect(listed.stdout).toContain(`${RUN_PREFIX} --event PreToolUse --name lane-a >/dev/null`);
  }, 40000);
});

// Keep claude-code and codex untouched by the new harness option.
describe("existing harnesses", () => {
  it("still install to their own files", async () => {
    const home = await root();
    await installHooks("claude-code", "user", undefined, home, home);
    expect(JSON.parse(await readFile(hooksPath("claude-code", "user", home, home), "utf8")).hooks.Stop).toBeDefined();
  });
});
