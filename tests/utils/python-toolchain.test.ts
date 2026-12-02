import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock("node:fs", () => ({
  existsSync: vi.fn(),
}));

vi.mock("which", () => ({
  default: vi.fn(),
}));

vi.mock("../../src/utils/config.js", () => ({
  loadConfig: vi.fn(() => ({})),
  saveConfig: vi.fn(),
  getConfigPath: vi.fn(() => "/unused/config.yaml"),
}));

import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import which from "which";
import { loadConfig } from "../../src/utils/config.js";
import { setupVenv } from "../../src/commands/init.js";
import { WORKFLOW_PYTHON_RUNNER } from "../../src/utils/workflow-python-runner.js";
import { ACETEAM_NODES_SPEC, ACETEAM_NODES_VERSION, MANAGED_VENV_DIRNAME, WORKFLOW_ENGINE_SPEC, WORKFLOW_ENGINE_VERSION, isManagedWorkflowVenvDirName } from "../../src/utils/runtime-versions.js";
import {
  findUv,
  findPython,
  createVenv,
  installAceteamNodes,
  getVenvPythonPath,
  getManagedVenvDir,
} from "../../src/utils/python.js";

const mockExecFileSync = vi.mocked(execFileSync);
const mockWhich = vi.mocked(which);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadConfig).mockReturnValue({});
});

describe("findUv", () => {
  it("returns uv path when found", async () => {
    mockWhich.mockResolvedValue("/usr/bin/uv" as never);
    const result = await findUv();
    expect(result).toBe("/usr/bin/uv");
  });

  it("returns null when uv not installed", async () => {
    mockWhich.mockRejectedValue(new Error("not found"));
    const result = await findUv();
    expect(result).toBeNull();
  });
});

describe("findPython", () => {
  it("finds python3 when version >= 3.12", async () => {
    mockWhich.mockResolvedValue("/usr/bin/python3" as never);
    mockExecFileSync.mockReturnValue("Python 3.12.3\n");

    const result = await findPython();
    expect(result).toBe("/usr/bin/python3");
  });

  it("rejects python3 < 3.12 and tries python", async () => {
    mockWhich
      .mockResolvedValueOnce("/usr/bin/python3" as never)
      .mockResolvedValueOnce("/usr/bin/python" as never);
    mockExecFileSync
      .mockReturnValueOnce("Python 3.10.5\n")
      .mockReturnValueOnce("Python 3.13.0\n");

    const result = await findPython();
    expect(result).toBe("/usr/bin/python");
  });

  it("returns null when no suitable Python found", async () => {
    mockWhich.mockRejectedValue(new Error("not found"));
    const result = await findPython();
    expect(result).toBeNull();
  });
});

describe("createVenv", () => {
  it("preserves an existing custom environment and refuses to run uv for either call path", async () => {
    const scratch = await mkdtemp(join(process.cwd(), ".venv-safety-"));
    const customVenv = join(scratch, "custom-venv");
    const marker = join(customVenv, "user-package-marker");
    try {
      await mkdir(customVenv);
      await writeFile(marker, "keep this package");

      await expect(createVenv(null, customVenv, { onProgress: vi.fn() })).rejects.toThrow(
        "Refusing to replace existing unmanaged Python environment"
      );
      await expect(createVenv(null, customVenv)).rejects.toThrow(
        "Refusing to replace existing unmanaged Python environment"
      );

      expect(await readFile(marker, "utf8")).toBe("keep this package");
      expect(mockExecFileSync).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("uses uv venv when uv is available with python path", async () => {
    mockWhich.mockResolvedValue("/usr/bin/uv" as never);

    await createVenv("/usr/bin/python3", "/home/user/.ace/venv");

    expect(mockExecFileSync).toHaveBeenCalledWith(
      "/usr/bin/uv",
      ["venv", "/home/user/.ace/venv", "--python", "/usr/bin/python3"],
      { stdio: "pipe" }
    );
  });

  it("uses uv venv with --python 3.12 when no python path", async () => {
    mockWhich.mockResolvedValue("/usr/bin/uv" as never);

    await createVenv(null, "/home/user/.ace/venv");

    expect(mockExecFileSync).toHaveBeenCalledWith(
      "/usr/bin/uv",
      ["venv", "/home/user/.ace/venv", "--python", "3.12"],
      { stdio: "pipe" }
    );
  });

  it("falls back to python -m venv when uv unavailable", async () => {
    mockWhich.mockRejectedValue(new Error("not found"));

    await createVenv("/usr/bin/python3", "/home/user/.ace/venv");

    expect(mockExecFileSync).toHaveBeenCalledWith(
      "/usr/bin/python3",
      ["-m", "venv", "/home/user/.ace/venv"],
      { stdio: "pipe" }
    );
  });

  it("throws when no uv and no python", async () => {
    mockWhich.mockRejectedValue(new Error("not found"));

    await expect(createVenv(null, "/home/user/.ace/venv")).rejects.toThrow(
      "No Python found and uv is not installed"
    );
  });
});

describe("installAceteamNodes", () => {
  it("uses one version source for the install, managed directory, and readiness probe", () => {
    expect(WORKFLOW_ENGINE_SPEC).toBe(`aceteam-workflow-engine==${WORKFLOW_ENGINE_VERSION}`);
    expect(ACETEAM_NODES_SPEC).toBe(`aceteam-nodes[llm]==${ACETEAM_NODES_VERSION}`);
    expect(MANAGED_VENV_DIRNAME).toBe(`venv-workflow2-${WORKFLOW_ENGINE_VERSION.match(/rc\d+$/)?.[0] ?? WORKFLOW_ENGINE_VERSION}`);
    expect(WORKFLOW_PYTHON_RUNNER).toContain(`ENGINE_VERSION = "${WORKFLOW_ENGINE_VERSION}"`);
    expect(WORKFLOW_PYTHON_RUNNER).toContain(`NODES_VERSION = "${ACETEAM_NODES_VERSION}"`);
  });
  it("migrates saved rc20 init config and installs with pip when uv is unavailable", async () => {
    mockWhich.mockRejectedValue(new Error("not found"));
    const oldDir = join(homedir(), ".ace", "venv-workflow2-rc20");
    const currentDir = join(homedir(), ".ace", MANAGED_VENV_DIRNAME);
    vi.mocked(loadConfig).mockReturnValue({ venv_dir: oldDir });

    const selected = getManagedVenvDir(loadConfig().venv_dir);
    expect(selected).toBe(currentDir);
    const { venvDir, venvPython } = await setupVenv("/usr/bin/python3", selected);
    expect(venvDir).toBe(currentDir);
    expect(venvPython).toBe(getVenvPythonPath(currentDir));
    await installAceteamNodes(venvPython);

    expect(mockExecFileSync).toHaveBeenCalledWith(
      "/usr/bin/python3", ["-m", "venv", currentDir], { stdio: "pipe" }
    );
    expect(mockExecFileSync).toHaveBeenCalledWith(
      venvPython,
      ["-m", "pip", "install", ACETEAM_NODES_SPEC, WORKFLOW_ENGINE_SPEC],
      { stdio: ["ignore", "inherit", "inherit"] }
    );
  });

  it("treats RC and GA workflow directories as managed but preserves custom paths", () => {
    const aceDir = join(homedir(), ".ace");
    const current = join(aceDir, MANAGED_VENV_DIRNAME);
    expect(isManagedWorkflowVenvDirName(MANAGED_VENV_DIRNAME)).toBe(true);
    expect(getManagedVenvDir(join(aceDir, MANAGED_VENV_DIRNAME))).toBe(current);
    expect(getManagedVenvDir(join(aceDir, "venv-workflow2-rc1"))).toBe(current);
    expect(getManagedVenvDir(join(aceDir, "venv-workflow2-rc999"))).toBe(current);
    expect(getManagedVenvDir(join(aceDir, "venv-workflow2-2.0.0"))).toBe(current);
    expect(getManagedVenvDir(join(aceDir, "venv-workflow2-1.9.0"))).toBe(current);
    expect(getManagedVenvDir(join(aceDir, "custom-rc20"))).toBe(join(aceDir, "custom-rc20"));
    expect(getManagedVenvDir(join(aceDir, "nested", "venv-workflow2-rc20"))).toBe(join(aceDir, "nested", "venv-workflow2-rc20"));
    expect(getManagedVenvDir(join(aceDir, "nested", "venv-workflow2-1.9.0"))).toBe(join(aceDir, "nested", "venv-workflow2-1.9.0"));
  });

  it("uses uv pip install when uv is available", async () => {
    mockWhich.mockResolvedValue("/usr/bin/uv" as never);

    await installAceteamNodes("/home/user/.ace/venv/bin/python");

    expect(mockExecFileSync).toHaveBeenCalledWith(
      "/usr/bin/uv",
      ["pip", "install", ACETEAM_NODES_SPEC, WORKFLOW_ENGINE_SPEC, "--python", "/home/user/.ace/venv/bin/python"],
      { stdio: ["ignore", "inherit", "inherit"] }
    );
  });

  it("installs through pip in the new managed RC venv when uv is unavailable", async () => {
    mockWhich.mockRejectedValue(new Error("not found"));
    const managedPython = getVenvPythonPath(join(homedir(), ".ace", MANAGED_VENV_DIRNAME));

    await installAceteamNodes(managedPython);

    expect(mockExecFileSync).toHaveBeenCalledWith(
      managedPython,
      ["-m", "pip", "install", ACETEAM_NODES_SPEC, WORKFLOW_ENGINE_SPEC],
      { stdio: ["ignore", "inherit", "inherit"] }
    );
  });

  it("never falls back to pip on an unmanaged interpreter", async () => {
    mockWhich.mockRejectedValue(new Error("not found"));

    await expect(installAceteamNodes("/usr/bin/python3")).rejects.toThrow(
      "uv is required"
    );
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });
});
