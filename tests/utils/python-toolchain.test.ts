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
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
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
  async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
    const scratch = await mkdtemp(join(tmpdir(), "ace-venv-test-"));
    const previousHome = process.env.HOME;
    process.env.HOME = scratch;
    try {
      await run(scratch);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await rm(scratch, { recursive: true, force: true });
    }
  }

  function mockUvSpawn(): void {
    vi.mocked(spawn).mockImplementation(() => {
      const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn> };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = vi.fn();
      queueMicrotask(() => child.emit("close", 0));
      return child as unknown as ReturnType<typeof spawn>;
    });
    mockWhich.mockResolvedValue("/usr/bin/uv" as never);
  }

  it("preserves an existing custom environment and refuses to run uv for either call path", async () => {
    await withTempHome(async (scratch) => {
      const customVenv = join(scratch, "custom-venv");
      const marker = join(customVenv, "user-package-marker");
      await mkdir(customVenv);
      await writeFile(marker, "keep this package");
      mockExecFileSync.mockReturnValue("Python 3.11.9\n");

      await expect(createVenv(null, customVenv, { onProgress: vi.fn() })).rejects.toThrow(
        /runs Python 3\.11\.9; Ace needs Python 3\.12\+.*venv_dir in ~\/\.ace\/config\.yaml/
      );
      await expect(createVenv(null, customVenv)).rejects.toThrow(
        "Refusing to replace existing unmanaged Python environment"
      );

      expect(await readFile(marker, "utf8")).toBe("keep this package");
      expect(mockExecFileSync.mock.calls.every(([, args]) => Array.isArray(args) && args[0] === "--version")).toBe(true);
      expect(spawn).not.toHaveBeenCalled();
    });
  });

  it("clears an existing current managed environment before recreation", async () => {
    await withTempHome(async (home) => {
      const managed = join(home, ".ace", MANAGED_VENV_DIRNAME);
      await mkdir(managed, { recursive: true });
      mockUvSpawn();

      await createVenv(null, managed, { onProgress: vi.fn() });

      expect(spawn).toHaveBeenCalledWith("/usr/bin/uv", ["venv", managed, "--python", "3.12", "--clear"], expect.any(Object));
    });
  });

  it("clears an existing previous managed release candidate environment", async () => {
    await withTempHome(async (home) => {
      const managed = join(home, ".ace", "venv-workflow2-rc20");
      await mkdir(managed, { recursive: true });
      mockUvSpawn();

      await createVenv(null, managed, { onProgress: vi.fn() });

      expect(spawn).toHaveBeenCalledWith("/usr/bin/uv", ["venv", managed, "--python", "3.12", "--clear"], expect.any(Object));
    });
  });

  it("does not clear a managed environment that does not exist yet", async () => {
    await withTempHome(async (home) => {
      const managed = join(home, ".ace", MANAGED_VENV_DIRNAME);
      mockUvSpawn();

      await createVenv(null, managed, { onProgress: vi.fn() });

      expect(spawn).toHaveBeenCalledWith("/usr/bin/uv", ["venv", managed, "--python", "3.12"], expect.any(Object));
    });
  });

  it("refuses a managed-name symlink, including with a trailing slash", async () => {
    await withTempHome(async (home) => {
      const managed = join(home, ".ace", MANAGED_VENV_DIRNAME);
      const target = join(home, "custom-venv");
      await mkdir(join(home, ".ace"));
      await mkdir(target);
      await symlink(target, managed, "dir");
      mockUvSpawn();

      await expect(createVenv(null, `${managed}/`, { onProgress: vi.fn() })).rejects.toThrow("Refusing to replace existing unmanaged Python environment");
      expect(spawn).not.toHaveBeenCalled();
    });
  });

  it("refuses a populated managed-name directory outside ~/.ace", async () => {
    await withTempHome(async (home) => {
      const outside = join(home, "elsewhere", MANAGED_VENV_DIRNAME);
      await mkdir(outside, { recursive: true });
      await writeFile(join(outside, "user-package-marker"), "keep");
      mockUvSpawn();

      await expect(createVenv(null, outside, { onProgress: vi.fn() })).rejects.toThrow("Refusing to replace existing unmanaged Python environment");
      expect(spawn).not.toHaveBeenCalled();
    });
  });

  it("permits an empty pre-created custom directory without --clear", async () => {
    await withTempHome(async (home) => {
      const custom = join(home, "custom-venv");
      await mkdir(custom);
      mockUvSpawn();

      await createVenv(null, custom, { onProgress: vi.fn() });

      expect(spawn).toHaveBeenCalledWith("/usr/bin/uv", ["venv", custom, "--python", "3.12"], expect.any(Object));
    });
  });

  it("uses uv venv when uv is available with python path", async () => {
    await withTempHome(async (home) => {
      const venvDir = join(home, ".ace", "venv");
      mockWhich.mockResolvedValue("/usr/bin/uv" as never);

      await createVenv("/usr/bin/python3", venvDir);

      expect(mockExecFileSync).toHaveBeenCalledWith(
        "/usr/bin/uv",
        ["venv", venvDir, "--python", "/usr/bin/python3"],
        { stdio: "pipe" }
      );
    });
  });

  it("uses uv venv with --python 3.12 when no python path", async () => {
    await withTempHome(async (home) => {
      const venvDir = join(home, ".ace", "venv");
      mockWhich.mockResolvedValue("/usr/bin/uv" as never);

      await createVenv(null, venvDir);

      expect(mockExecFileSync).toHaveBeenCalledWith(
        "/usr/bin/uv",
        ["venv", venvDir, "--python", "3.12"],
        { stdio: "pipe" }
      );
    });
  });

  it("falls back to python -m venv when uv unavailable", async () => {
    await withTempHome(async (home) => {
      const venvDir = join(home, ".ace", "venv");
      mockWhich.mockRejectedValue(new Error("not found"));

      await createVenv("/usr/bin/python3", venvDir);

      expect(mockExecFileSync).toHaveBeenCalledWith(
        "/usr/bin/python3",
        ["-m", "venv", venvDir],
        { stdio: "pipe" }
      );
    });
  });

  it("throws when no uv and no python", async () => {
    await withTempHome(async (home) => {
      mockWhich.mockRejectedValue(new Error("not found"));

      await expect(createVenv(null, join(home, ".ace", "venv"))).rejects.toThrow(
        "No Python found and uv is not installed"
      );
    });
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
