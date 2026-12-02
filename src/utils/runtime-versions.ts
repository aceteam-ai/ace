import versions from "./runtime-versions.json";

/** Versions shared by installation, managed paths, CI, and the Python readiness probe. */
export const WORKFLOW_ENGINE_VERSION = versions.workflowEngine;
export const ACETEAM_NODES_VERSION = versions.nodes;
export const UV_VERSION = versions.uv;
export const UV_INSTALLER_SHA256 = versions.uvInstallerSha256;

export const WORKFLOW_ENGINE_SPEC = `${versions.workflowEnginePackage}==${WORKFLOW_ENGINE_VERSION}`;
export const ACETEAM_NODES_SPEC = `${versions.nodesPackage}[${versions.nodesExtra}]==${ACETEAM_NODES_VERSION}`;
const MANAGED_VENV_PREFIX = "venv-workflow2-";
export const MANAGED_VENV_DIRNAME = `${MANAGED_VENV_PREFIX}${WORKFLOW_ENGINE_VERSION.match(/rc\d+$/)?.[0] ?? WORKFLOW_ENGINE_VERSION}`;

/** Only Ace's versioned workflow environments under ~/.ace are replaceable. */
export function isManagedWorkflowVenvDirName(name: string): boolean {
  if (!name.startsWith(MANAGED_VENV_PREFIX)) return false;
  const version = name.slice(MANAGED_VENV_PREFIX.length);
  return /^rc\d+$/.test(version) || /^\d+\.\d+\.\d+$/.test(version);
}
