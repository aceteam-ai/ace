import { afterEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexWakeError, WAKE_MESSAGE, wakeCodexSession } from "../../src/commands/codex-wake.js";
import { createProgram, main } from "../../src/index.js";

const id = "123e4567-e89b-42d3-a456-426614174000";
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
});

/** A fake codex that records argv, one entry per line, and behaves by FAKE_CODEX_MODE. */
async function fakeCodex() {
  const dir = await mkdtemp(join(tmpdir(), "ace-wake-"));
  roots.push(dir);
  const log = join(dir, "argv.log");
  const bin = join(dir, "codex");
  await writeFile(bin, `#!/bin/sh
printf '%s\\n' "$@" >> "${log}"
printf -- '--end--\\n' >> "${log}"
case "$FAKE_CODEX_MODE" in
  missing) echo "Error: failed to queue session message: thread/queue/add failed: no rollout found for thread id $3 (code -32603)" >&2; exit 1 ;;
  unreachable) echo "Error: failed to connect to /secret/path/app-server-control.sock" >&2; exit 1 ;;
  hang) exec sleep 30 ;;
  grandchild) sleep 30 & echo $! > "${log}.child"; wait ;;
  *) exit 0 ;;
esac
`);
  await chmod(bin, 0o755);
  // A decoy tmux that must never be invoked.
  const tmuxLog = join(dir, "tmux.log");
  await writeFile(join(dir, "tmux"), `#!/bin/sh\necho "$@" >> "${tmuxLog}"\n`);
  await chmod(join(dir, "tmux"), 0o755);
  return { dir, bin, log, tmuxLog };
}
const calls = async (log: string) => (await readFile(log, "utf8").catch(() => "")).trim();
const idle = { harnessSessionId: id, state: "idle", pending: 3 };

describe("native Codex wake", () => {
  it("enqueues a constant wake message through codex queue with an exact argv", async () => {
    const fake = await fakeCodex();
    const result = await wakeCodexSession(idle, { codexBin: fake.bin, env: { PATH: fake.dir, FAKE_CODEX_MODE: "ok" } });
    expect(result).toEqual({ status: "queued" });
    expect((await calls(fake.log)).split("\n")).toEqual(["queue", "--thread", id, "--message", WAKE_MESSAGE, "--end--"]);
    expect(await calls(fake.tmuxLog)).toBe("");
  });

  it("refuses a session that is not idle without invoking codex", async () => {
    const fake = await fakeCodex();
    for (const state of ["busy", "blocked", "gone", "", "IDLE "]) {
      await expect(wakeCodexSession({ ...idle, state }, { codexBin: fake.bin })).rejects.toMatchObject({ code: "not_idle" });
    }
    await expect(wakeCodexSession({ ...idle, pending: 0 }, { codexBin: fake.bin })).rejects.toMatchObject({ code: "nothing_pending" });
    expect(await calls(fake.log)).toBe("");
  });

  it("returns a typed error for a missing session and never retries or falls back", async () => {
    const fake = await fakeCodex();
    const error = await wakeCodexSession(idle, { codexBin: fake.bin, env: { PATH: fake.dir, FAKE_CODEX_MODE: "missing" } }).catch(e => e);
    expect(error).toBeInstanceOf(CodexWakeError);
    expect(error.code).toBe("session_not_found");
    expect(error.message).not.toContain(id);
    expect((await calls(fake.log)).match(/--end--/g)).toHaveLength(1);
    expect(await calls(fake.tmuxLog)).toBe("");
  });

  it("types unreachable, absent and hung codex without echoing its output", async () => {
    const fake = await fakeCodex();
    const unreachable = await wakeCodexSession(idle, { codexBin: fake.bin, env: { PATH: fake.dir, FAKE_CODEX_MODE: "unreachable" } }).catch(e => e);
    expect(unreachable.code).toBe("unreachable");
    expect(unreachable.message).not.toContain("secret");
    await expect(wakeCodexSession(idle, { codexBin: join(fake.dir, "absent") })).rejects.toMatchObject({ code: "codex_unavailable" });
    await expect(wakeCodexSession(idle, { codexBin: fake.bin, env: { PATH: `${fake.dir}:/usr/bin:/bin`, FAKE_CODEX_MODE: "hang" }, timeoutMs: 200 })).rejects.toMatchObject({ code: "timeout" });
  });

  it("ends the call at the timeout and kills a grandchild that holds stderr", async () => {
    const fake = await fakeCodex();
    const started = Date.now();
    const error = await wakeCodexSession(idle, { codexBin: fake.bin, env: { PATH: `${fake.dir}:/usr/bin:/bin`, FAKE_CODEX_MODE: "grandchild" }, timeoutMs: 300 }).catch(e => e);
    expect(error.code).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(3000);
    const pid = Number((await readFile(`${fake.log}.child`, "utf8")).trim());
    expect(pid).toBeGreaterThan(1);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 2000 });
  });

  it("accepts only a UUID thread id, never a session name or an option-shaped value", async () => {
    const fake = await fakeCodex();
    for (const harnessSessionId of ["my-lane", "--help", `${id}; rm -rf /`, `${id} --message x`, ""]) {
      await expect(wakeCodexSession({ ...idle, harnessSessionId }, { codexBin: fake.bin })).rejects.toMatchObject({ code: "invalid_session_id" });
    }
    expect(await calls(fake.log)).toBe("");
  });

  it("exposes ace hooks wake with typed JSON errors and exit status", async () => {
    const fake = await fakeCodex();
    vi.stubEnv("PATH", fake.dir);
    vi.stubEnv("FAKE_CODEX_MODE", "ok");
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const run = async (...args: string[]) => {
      const argv = ["node", "ace", "hooks", "wake", "--harness-session-id", id, "--pending", "2", ...args];
      await (await createProgram(argv)).parseAsync(argv);
    };
    await run("--state", "idle");
    expect(process.exitCode ?? 0).toBe(0);
    expect(stdout.mock.calls.join("")).toContain("Queued");
    stdout.mockClear();
    await run("--state", "idle", "--quiet");
    expect(stdout).not.toHaveBeenCalled();
    for (const bad of ["abc", "0x5", "1e3", "", "-1"]) {
      process.exitCode = undefined;
      const argv = ["node", "ace", "hooks", "wake", "--harness-session-id", id, "--state", "idle", "--pending", bad];
      await main(argv);
      expect(process.exitCode, bad).toBe(2);
    }
    expect(stderr.mock.calls.join("")).not.toContain("nothing_pending");
    process.exitCode = undefined;
    await run("--state", "busy", "--json");
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(stderr.mock.calls.at(-1)?.[0]))).toEqual({ error: { code: "not_idle", message: expect.any(String) } });
    expect((await calls(fake.log)).match(/--end--/g)).toHaveLength(2);
    vi.unstubAllEnvs();
  });

  it("contains no tmux, keystroke, or PTY mechanism", async () => {
    const source = await readFile(join(process.cwd(), "src/commands/codex-wake.ts"), "utf8");
    expect(source).not.toMatch(/tmux|send-keys|node-pty|\bpty\b|shell:\s*true|\bexec\(/i);
  });
});
