import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import which from "which";
import { createInterface } from "node:readline/promises";
import { getConfigPath, loadConfig, saveConfig } from "../../src/utils/config.js";
import * as output from "../../src/utils/output.js";
import { initCommand } from "../../src/commands/init.js";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn(), spawn: vi.fn() }));
vi.mock("which", () => ({ default: vi.fn() }));
vi.mock("node:readline/promises", () => ({ createInterface: vi.fn() }));
vi.mock("../../src/utils/config.js", () => ({
  getConfigPath: vi.fn(), loadConfig: vi.fn(), saveConfig: vi.fn(),
}));
vi.mock("../../src/utils/output.js", () => ({
  success: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
}));
vi.mock("../../src/utils/provider-detect.js", () => ({
  detectProvider: vi.fn(async () => ({ provider: null })), providerLabel: vi.fn(() => ""),
}));
vi.mock("../../src/utils/proxy.js", () => ({
  applyProxyUpstreamFlag: vi.fn((env: NodeJS.ProcessEnv) => env),
  detectContainerRuntime: vi.fn(() => null), inspectProxyForInit: vi.fn(), startProxy: vi.fn(),
}));

const mockExec = vi.mocked(execFileSync);
const mockSpawn = vi.mocked(spawn);
let scratch: string;
let oldHome: string | undefined;

function mockRuntimeProbe(ready: boolean): void {
  mockSpawn.mockImplementation(() => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn>;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = vi.fn();
    queueMicrotask(() => {
      child.stdout.write(JSON.stringify({ ready }));
      child.emit("close", ready ? 0 : 1);
    });
    return child as unknown as ReturnType<typeof spawn>;
  });
}

async function runInit(): Promise<void> {
  await initCommand.parseAsync([], { from: "user" });
}

describe("ace init with a configured custom environment", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    oldHome = process.env.HOME;
    scratch = await mkdtemp(join(tmpdir(), "ace-init-custom-"));
    process.env.HOME = scratch;
    const configPath = join(scratch, ".ace", "config.yaml");
    await mkdir(join(scratch, ".ace"));
    await writeFile(configPath, "test config");
    vi.mocked(getConfigPath).mockReturnValue(configPath);
    vi.mocked(which).mockImplementation(async (name) => name === "uv" ? "/usr/bin/uv" : "/usr/bin/python3");
    vi.mocked(createInterface).mockReturnValue({ question: vi.fn(async () => "n"), close: vi.fn() } as unknown as ReturnType<typeof createInterface>);
    mockExec.mockImplementation((_command, args) => {
      if (args[0] === "--version") return "Python 3.12.4\n";
      if (args[0] === "-c") throw new Error("runtime absent");
      throw new Error(`Unexpected subprocess: ${args.join(" ")}`);
    });
  });

  afterEach(async () => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    await rm(scratch, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("refuses a missing custom venv before any creation command", async () => {
    const custom = join(scratch, "missing-custom-venv");
    vi.mocked(loadConfig).mockReturnValue({ venv_dir: custom });
    mockExec.mockImplementation((command, args) => {
      if (args[0] === "--version" && command === join(custom, "bin", "python")) throw new Error("ENOENT");
      if (args[0] === "--version") return "Python 3.12.4\n";
      throw new Error(`Unexpected subprocess: ${args.join(" ")}`);
    });
    vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("init-exit"); });

    await expect(runInit()).rejects.toThrow("init-exit");

    expect(vi.mocked(output.error)).toHaveBeenCalledWith(expect.stringMatching(/read-only.*Python 3\.12\+.*venv_dir/));
    expect(existsSync(custom)).toBe(false);
    expect(mockExec.mock.calls.every(([, args]) => args[0] === "--version")).toBe(true);
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(saveConfig).not.toHaveBeenCalled();
  });

  it("reports the read-only venv_dir fix when Python 3.12 lacks the runtime", async () => {
    const custom = join(scratch, "custom-venv");
    await mkdir(join(custom, "bin"), { recursive: true });
    await writeFile(join(custom, "bin", "python"), "");
    vi.mocked(loadConfig).mockReturnValue({ venv_dir: custom });
    mockRuntimeProbe(false);
    vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("init-exit"); });

    await expect(runInit()).rejects.toThrow("init-exit");

    expect(vi.mocked(output.error)).toHaveBeenCalledWith(expect.stringMatching(/read-only and lacks the required runtime.*Ace will not install packages.*venv_dir/));
    expect(vi.mocked(output.error)).not.toHaveBeenCalledWith(expect.stringContaining("Try manually: uv pip install"));
    expect(mockExec.mock.calls.every(([, args]) => args[0] === "--version")).toBe(true);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(saveConfig).not.toHaveBeenCalled();
  });

  it("skips dependency installation after a valid custom runtime probe", async () => {
    const custom = join(scratch, "custom-venv");
    await mkdir(join(custom, "bin"), { recursive: true });
    await writeFile(join(custom, "bin", "python"), "");
    vi.mocked(loadConfig).mockReturnValue({ venv_dir: custom, default_model: "test-model" });
    mockRuntimeProbe(true);
    const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("init-exit"); });

    await runInit();

    expect(exit).not.toHaveBeenCalled();
    expect(vi.mocked(output.error)).not.toHaveBeenCalled();
    expect(vi.mocked(output.success)).toHaveBeenCalledWith(`Verified read-only custom venv: ${custom}`);
    expect(mockExec.mock.calls.every(([, args]) => args[0] === "--version" || args[0] === "-c")).toBe(true);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(saveConfig).toHaveBeenCalled();
  });
});
