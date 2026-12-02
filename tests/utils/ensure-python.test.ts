import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("node:fs", () => ({ existsSync: vi.fn(() => true) }));
vi.mock("../../src/utils/config.js", () => ({ loadConfig: vi.fn(() => ({})), saveConfig: vi.fn() }));
vi.mock("../../src/utils/python.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/utils/python.js")>()),
  createVenv: vi.fn(async () => {}),
  getPythonVersion: vi.fn(() => ({ major: 3, minor: 12, patch: 3 })),
  getVenvPythonPath: vi.fn(() => "/managed/bin/python"),
  installAceteamNodes: vi.fn(async () => {}),
  isAceteamNodesReady: vi.fn(async () => false),
  verifyCustomVenv: vi.fn(async () => "/managed/bin/python"),
}));

import { loadConfig, saveConfig } from "../../src/utils/config.js";
import { createVenv, getVenvPythonPath, installAceteamNodes, isAceteamNodesReady, verifyCustomVenv } from "../../src/utils/python.js";
import { ensurePython, resetPythonBootstrapForTests } from "../../src/utils/ensure-python.js";

const ready = vi.mocked(isAceteamNodesReady);
const install = vi.mocked(installAceteamNodes);
beforeEach(() => {
  vi.clearAllMocks();
  resetPythonBootstrapForTests();
  vi.mocked(loadConfig).mockReturnValue({});
  vi.mocked(getVenvPythonPath).mockReturnValue("/managed/bin/python");
  vi.mocked(verifyCustomVenv).mockResolvedValue("/managed/bin/python");
  ready.mockResolvedValue(false);
  install.mockResolvedValue();
});

describe("lazy Python bootstrap", () => {
  it("uses a verified custom environment rather than a different configured interpreter", async () => {
    const custom = join(tmpdir(), "custom-venv");
    const customPython = join(custom, "bin", "python");
    vi.mocked(loadConfig).mockReturnValue({ venv_dir: custom, python_path: "/other/python" });
    vi.mocked(getVenvPythonPath).mockReturnValue(customPython);
    vi.mocked(verifyCustomVenv).mockResolvedValue(customPython);
    ready.mockResolvedValue(true);

    await expect(ensurePython()).resolves.toBe(customPython);

    expect(verifyCustomVenv).toHaveBeenCalledWith(custom, expect.any(AbortSignal));
    expect(ready).not.toHaveBeenCalled();
    expect(createVenv).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
    expect(saveConfig).toHaveBeenCalledWith(expect.objectContaining({ venv_dir: custom, python_path: customPython }));
  });

  it("leaves a custom environment's package files unchanged when its runtime is wrong", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "ace-custom-venv-"));
    const custom = join(scratch, "custom");
    const packageDir = join(custom, "lib", "site-packages");
    const marker = join(packageDir, "user-package.dist-info");
    try {
      await mkdir(packageDir, { recursive: true });
      await writeFile(marker, "installed by user");
      vi.mocked(loadConfig).mockReturnValue({ venv_dir: custom, python_path: "/other/python" });
      vi.mocked(getVenvPythonPath).mockReturnValue(join(custom, "bin", "python"));
      vi.mocked(verifyCustomVenv).mockRejectedValue(new Error("Custom environment is read-only and lacks the pinned runtime"));
      ready.mockResolvedValue(true);

      await expect(ensurePython()).rejects.toThrow("read-only and lacks the pinned runtime");

      expect(await readFile(marker, "utf8")).toBe("installed by user");
      expect(createVenv).not.toHaveBeenCalled();
      expect(install).not.toHaveBeenCalled();
      expect(saveConfig).not.toHaveBeenCalled();
      expect(ready).not.toHaveBeenCalled();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("reuses a verified configured runtime without installing", async () => {
    vi.mocked(loadConfig).mockReturnValue({ python_path: "/configured/python", patterns_dir: "/keep" });
    ready.mockResolvedValue(true);
    await expect(ensurePython()).resolves.toBe("/configured/python");
    expect(createVenv).not.toHaveBeenCalled();
    expect(saveConfig).not.toHaveBeenCalled();
  });

  it("creates, installs, verifies, and preserves unrelated config", async () => {
    vi.mocked(loadConfig).mockReturnValue({ patterns_dir: "/keep" });
    ready.mockImplementation(async () => install.mock.calls.length > 0);
    await expect(ensurePython()).resolves.toBe("/managed/bin/python");
    expect(createVenv).not.toHaveBeenCalled();
    expect(install).toHaveBeenCalledOnce();
    expect(saveConfig).toHaveBeenCalledWith(expect.objectContaining({ patterns_dir: "/keep", python_path: "/managed/bin/python" }));
  });

  it("moves the previous managed rc20 environment to the rc22 path", async () => {
    const previous = join(homedir(), ".ace", "venv-workflow2-rc20");
    const current = join(homedir(), ".ace", "venv-workflow2-rc22");
    vi.mocked(loadConfig).mockReturnValue({ python_path: join(previous, "bin", "python"), venv_dir: previous });
    ready.mockImplementation(async () => install.mock.calls.length > 0);

    await expect(ensurePython()).resolves.toBe("/managed/bin/python");
    expect(getVenvPythonPath).toHaveBeenCalledWith(current);
    expect(saveConfig).toHaveBeenCalledWith(expect.objectContaining({ venv_dir: current }));
  });

  it("retries after a failed install", async () => {
    install.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce();
    ready.mockImplementation(async () => install.mock.calls.length > 0);
    await expect(ensurePython()).rejects.toThrow("offline");
    ready.mockImplementation(async () => install.mock.calls.length > 1);
    await expect(ensurePython()).resolves.toBe("/managed/bin/python");
    expect(install).toHaveBeenCalledTimes(2);
  });

  it("shares one bootstrap among concurrent callers", async () => {
    let release!: () => void;
    install.mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
    ready.mockResolvedValue(false);
    const first = ensurePython();
    const second = ensurePython();
    while (!release) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(install).toHaveBeenCalledOnce();
    ready.mockResolvedValue(true);
    release();
    await expect(Promise.all([first, second])).resolves.toEqual(["/managed/bin/python", "/managed/bin/python"]);
  });

  it("cancels the shared work when its only caller aborts", async () => {
    install.mockImplementation((_path, options) => new Promise<void>((_resolve, reject) => options?.signal?.addEventListener("abort", () => {
      const error = new Error("cancelled"); error.name = "AbortError"; reject(error);
    })));
    const controller = new AbortController();
    const run = ensurePython({ signal: controller.signal });
    while (install.mock.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
  });
});
