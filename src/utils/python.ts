import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import which from "which";
import { loadConfig } from "./config.js";
import { WORKFLOW_PYTHON_RUNNER } from "./workflow-python-runner.js";
import { ACETEAM_NODES_SPEC, MANAGED_VENV_DIRNAME, UV_INSTALLER_SHA256, UV_VERSION, WORKFLOW_ENGINE_SPEC, isManagedWorkflowVenvDirName } from "./runtime-versions.js";

export { ACETEAM_NODES_SPEC, WORKFLOW_ENGINE_SPEC } from "./runtime-versions.js";
export { UV_VERSION } from "./runtime-versions.js";
function isManagedVenvDir(venvDir: string): boolean {
  return dirname(venvDir) === join(homedir(), ".ace") &&
    isManagedWorkflowVenvDirName(basename(venvDir));
}

export function isCustomVenvDir(configVenv?: string): boolean {
  if (!configVenv) return false;
  const selected = resolve(configVenv);
  return selected !== join(homedir(), ".ace", "venv") && !isManagedVenvDir(selected);
}

function unmanagedVenvError(venvDir: string, version?: PythonVersion | null): Error {
  const detected = version ? ` It runs Python ${version.major}.${version.minor}.${version.patch};` : "";
  return new Error(
    `Refusing to replace existing unmanaged Python environment at ${venvDir}.${detected} ` +
    "Ace needs Python 3.12+. Set venv_dir in ~/.ace/config.yaml to a Python 3.12+ environment, " +
    "or remove venv_dir to use the managed environment."
  );
}

export function getManagedVenvDir(configVenv?: string): string {
  const aceDir = join(homedir(), ".ace");
  return isCustomVenvDir(configVenv)
    ? resolve(configVenv!) : join(aceDir, MANAGED_VENV_DIRNAME);
}
export interface OperationOptions {
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

function abortError(): Error {
  const error = new Error("Operation cancelled");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

interface ProcessResult { stdout: string; stderr: string; code: number | null }

function runProcess(
  command: string,
  args: string[],
  options: OperationOptions & { env?: NodeJS.ProcessEnv; onStderr?: (text: string) => void } = {}
): Promise<ProcessResult> {
  throwIfAborted(options.signal);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: options.env ?? process.env,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let aborted = false;
    let forceTimer: NodeJS.Timeout | undefined;
    const appendBounded = (current: string, chunk: string) => (current + chunk).slice(-10 * 1024 * 1024);
    const cleanup = () => {
      options.signal?.removeEventListener("abort", onAbort);
      if (forceTimer) clearTimeout(forceTimer);
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const onAbort = () => {
      if (aborted) return;
      aborted = true;
      child.kill("SIGTERM");
      forceTimer = setTimeout(() => child.kill("SIGKILL"), 1_000);
      forceTimer.unref();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    child.stdout?.on("data", (data: Buffer) => { stdout = appendBounded(stdout, data.toString()); });
    child.stderr?.on("data", (data: Buffer) => {
      const text = data.toString();
      stderr = appendBounded(stderr, text);
      options.onStderr?.(text);
    });
    child.once("error", (error) => finish(() => reject(aborted ? abortError() : error)));
    child.once("close", (code) => finish(() => aborted ? reject(abortError()) : resolve({ stdout, stderr, code })));
  });
}
function managedUvPath(): string {
  return join(homedir(), ".ace", "bin", process.platform === "win32" ? "uv.exe" : "uv");
}

export async function findUv(): Promise<string | null> {
  const managed = managedUvPath();
  if (existsSync(managed)) return managed;
  try { return await which("uv"); } catch { return null; }
}

/** Download the versioned official installer, verify it, then install into Ace's own bin dir. */
export async function ensureUv(options: OperationOptions = {}): Promise<string> {
  const existing = await findUv();
  if (existing) return existing;
  throwIfAborted(options.signal);
  options.onProgress?.(`Downloading uv ${UV_VERSION}`);

  const windows = process.platform === "win32";
  const asset = windows ? "uv-installer.ps1" : "uv-installer.sh";
  const url = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${asset}`;
  const response = await fetch(url, { signal: options.signal });
  if (!response.ok) throw new Error(`Could not download uv installer (HTTP ${response.status})`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  const expected = windows ? UV_INSTALLER_SHA256.win32 : UV_INSTALLER_SHA256.default;
  if (digest !== expected) throw new Error("uv installer checksum verification failed");

  const tempDir = await mkdtemp(join(tmpdir(), "ace-uv-"));
  const installer = join(tempDir, asset);
  const installDir = join(homedir(), ".ace", "bin");
  try {
    await mkdir(installDir, { recursive: true });
    await writeFile(installer, bytes, { mode: 0o700 });
    options.onProgress?.(`Installing uv ${UV_VERSION}`);
    const env = { ...process.env, UV_UNMANAGED_INSTALL: installDir, UV_DISABLE_UPDATE: "1", UV_NO_MODIFY_PATH: "1" };
    const result = windows
      ? await runProcess("powershell.exe", powerShellInstallerArgs(installer), { ...options, env })
      : await runProcess("sh", [installer], { ...options, env });
    if (result.code !== 0) throw new Error(result.stderr.trim() || "uv installer failed");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
  const installed = managedUvPath();
  if (!existsSync(installed)) throw new Error("uv installer completed without producing an executable");
  return installed;
}

function powerShellInstallerArgs(installer: string): string[] {
  return ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", installer];
}

export interface PythonVersion { major: number; minor: number; patch: number }

export function getPythonVersion(pythonPath: string): PythonVersion | null {
  try {
    const text = execFileSync(pythonPath, ["--version"], { encoding: "utf-8", timeout: 5_000 }).trim();
    const match = text.match(/Python (\d+)\.(\d+)\.(\d+)/);
    return match ? { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) } : null;
  } catch { return null; }
}

export async function findPython(): Promise<string | null> {
  for (const name of ["python3", "python"]) {
    try {
      const path = await which(name);
      const version = getPythonVersion(path);
      if (version?.major === 3 && version.minor >= 12) return path;
    } catch { /* keep looking */ }
  }
  return null;
}

export function getVenvPythonPath(venvDir: string): string {
  return join(venvDir, process.platform === "win32" ? "Scripts" : "bin", process.platform === "win32" ? "python.exe" : "python");
}

export function isVenvValid(venvDir: string): boolean { return existsSync(getVenvPythonPath(venvDir)); }

export function isAceteamNodesInstalled(pythonPath: string): boolean {
  try {
    execFileSync(pythonPath, ["-c", WORKFLOW_PYTHON_RUNNER, "probe"], { stdio: "pipe", timeout: 15_000 });
    return true;
  } catch { return false; }
}

export async function isAceteamNodesReady(pythonPath: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const result = await runProcess(pythonPath, ["-c", WORKFLOW_PYTHON_RUNNER, "probe"], {
      signal,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    });
    if (result.code !== 0) return false;
    return (JSON.parse(result.stdout) as { ready?: boolean }).ready === true;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    return false;
  }
}

/** A configured custom venv is a caller-owned dependency, never an install target. */
export async function verifyCustomVenv(venvDir: string, signal?: AbortSignal): Promise<string> {
  const pythonPath = getVenvPythonPath(venvDir);
  const version = getPythonVersion(pythonPath);
  const guidance = "Set venv_dir in ~/.ace/config.yaml to a compatible environment, or remove it to use Ace's managed environment.";
  if (version?.major !== 3 || version.minor < 12) {
    const detected = version ? `Python ${version.major}.${version.minor}.${version.patch}` : "an unavailable Python executable";
    throw new Error(`Custom Python environment at ${venvDir} is read-only and has ${detected}; Ace needs Python 3.12+. ${guidance}`);
  }
  if (!await isAceteamNodesReady(pythonPath, signal)) {
    throw new Error(`Custom Python environment at ${venvDir} is read-only and lacks the required runtime (${WORKFLOW_ENGINE_SPEC} and ${ACETEAM_NODES_SPEC}), or its imports failed. Ace will not install packages into it. ${guidance}`);
  }
  return pythonPath;
}


export async function createVenv(pythonPath: string | null, venvDir: string, options?: OperationOptions): Promise<void> {
  venvDir = resolve(venvDir);
  const existing = await lstat(venvDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const managed = isManagedVenvDir(venvDir);
  // lstat does not follow the last path component, so a symlink is not a directory here.
  if (existing && !existing.isDirectory()) {
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to replace Python environment at ${venvDir}: the directory is a symlink.`);
    }
    throw unmanagedVenvError(venvDir);
  }
  if (existing && !managed && (await readdir(venvDir)).length > 0) {
    throw unmanagedVenvError(venvDir, getPythonVersion(getVenvPythonPath(venvDir)));
  }
  const uvPath = options ? await ensureUv(options) : await findUv();
  if (uvPath) {
    const args = ["venv", venvDir, "--python", pythonPath ?? "3.12"];
    if (options && existing && managed) args.push("--clear");
    if (!options) { execFileSync(uvPath, args, { stdio: "pipe" }); return; }
    options.onProgress?.("Creating managed Python 3.12 environment");
    const result = await runProcess(uvPath, args, options);
    if (result.code !== 0) throw new Error(result.stderr.trim() || "Could not create Python environment");
    return;
  }
  if (!pythonPath) throw new Error("No Python found and uv is not installed");
  if (!options) { execFileSync(pythonPath, ["-m", "venv", venvDir], { stdio: "pipe" }); return; }
  const result = await runProcess(pythonPath, ["-m", "venv", venvDir], options);
  if (result.code !== 0) throw new Error(result.stderr.trim() || "Could not create Python environment");
}

export async function installAceteamNodes(pythonPath: string, options?: OperationOptions): Promise<void> {
  pythonPath = resolve(pythonPath);
  const venvDir = dirname(dirname(pythonPath));
  if (!isManagedVenvDir(venvDir)) {
    throw new Error(`Refusing to install the Ace runtime into an unmanaged Python environment at ${venvDir}. Custom environments are read-only; remove venv_dir from ~/.ace/config.yaml to use the managed environment.`);
  }
  const target = await lstat(venvDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (target?.isSymbolicLink()) {
    throw new Error(`Refusing to install into the managed environment at ${venvDir}: the directory is a symlink.`);
  }
  const uvPath = options ? await ensureUv(options) : await findUv();
  if (uvPath) {
    const args = ["pip", "install", ACETEAM_NODES_SPEC, WORKFLOW_ENGINE_SPEC, "--python", pythonPath];
    if (!options) { execFileSync(uvPath, args, { stdio: ["ignore", "inherit", "inherit"] }); return; }
    options.onProgress?.("Installing the Ace workflow runtime");
    const result = await runProcess(uvPath, args, options);
    if (result.code !== 0) throw new Error(result.stderr.trim() || "Could not install the Ace workflow runtime");
    return;
  }
  // Explicit `ace init` may create a managed venv with stdlib first.
  execFileSync(pythonPath, ["-m", "pip", "install", ACETEAM_NODES_SPEC, WORKFLOW_ENGINE_SPEC], {
    stdio: ["ignore", "inherit", "inherit"],
  });
}

export interface RunResult {
  success: boolean;
  output?: Record<string, unknown>;
  errors?: Record<string, unknown>;
  error?: string;
  stderr?: string;
}
export interface ProgressEvent {
  type: "started" | "node_running" | "node_done" | "node_error";
  totalNodes?: number;
  currentNode?: number;
  nodeName?: string;
  message?: string;
}
export function parseProgressLine(line: string): ProgressEvent | null {
  const started = line.match(/Workflow started\s*\((\d+)\s*nodes?\)/i);
  if (started) return { type: "started", totalNodes: Number(started[1]) };
  const running = line.match(/\[([^\]]+)\]\s*running/i);
  if (running) return { type: "node_running", nodeName: running[1] };
  const done = line.match(/\[([^\]]+)\]\s*done/i);
  if (done) return { type: "node_done", nodeName: done[1] };
  const failed = line.match(/\[([^\]]+)\]\s*error:\s*(.*)/i);
  return failed ? { type: "node_error", nodeName: failed[1], message: failed[2] } : null;
}
export interface RunOptions {
  verbose?: boolean;
  config?: string;
  baseDir?: string;
  signal?: AbortSignal;
  onProgress?: (event: ProgressEvent) => void;
}

function providerEnvironment(): NodeJS.ProcessEnv {
  const config = loadConfig();
  return {
    ...process.env,
    ...(process.env.OPENAI_API_KEY || !config.api_keys?.openai ? {} : { OPENAI_API_KEY: config.api_keys.openai }),
    ...(process.env.ANTHROPIC_API_KEY || !config.api_keys?.anthropic ? {} : { ANTHROPIC_API_KEY: config.api_keys.anthropic }),
  };
}

export async function runWorkflow(
  pythonPath: string,
  filePath: string,
  input: Record<string, unknown>,
  options: RunOptions = {}
): Promise<RunResult> {
  const args = ["-c", WORKFLOW_PYTHON_RUNNER, "run", filePath, JSON.stringify(input), options.config ?? "", options.baseDir ?? join(homedir(), ".ace", "runs")];
  let completedNodes = 0;
  let totalNodes = 0;
  let pending = "";
  const result = await runProcess(pythonPath, args, {
    signal: options.signal,
    env: providerEnvironment(),
    onStderr: (chunk) => {
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const event = parseProgressLine(line.trim());
        if (!event) continue;
        if (event.type === "started") totalNodes = event.totalNodes ?? 0;
        if (event.type === "node_done") completedNodes++;
        if (event.type === "node_running") event.currentNode = completedNodes + 1;
        if (event.type === "node_done") event.currentNode = completedNodes;
        event.totalNodes ??= totalNodes;
        options.onProgress?.(event);
      }
      if (options.verbose) process.stderr.write(chunk);
    },
  });
  const stdout = result.stdout.trim();
  const stderr = result.stderr.trim();
  try {
    const parsed = JSON.parse(stdout || stderr) as RunResult;
    parsed.stderr = result.stderr;
    return parsed;
  } catch {
    return { success: false, error: stdout || stderr || `Process exited with code ${result.code}`, stderr: result.stderr };
  }
}

async function simplePythonCommand(pythonPath: string, args: string[]): Promise<Record<string, unknown>> {
  const result = await runProcess(pythonPath, args, { env: providerEnvironment() });
  try { return JSON.parse(result.stdout) as Record<string, unknown>; }
  catch { return { error: result.stderr.trim() || "Failed to parse Python output" }; }
}
export function validateWorkflow(pythonPath: string, filePath: string): Promise<Record<string, unknown>> {
  return simplePythonCommand(pythonPath, ["-c", WORKFLOW_PYTHON_RUNNER, "validate", filePath]);
}
export function listNodes(pythonPath: string): Promise<Record<string, unknown>> {
  return simplePythonCommand(pythonPath, ["-c", WORKFLOW_PYTHON_RUNNER, "nodes"]);
}
