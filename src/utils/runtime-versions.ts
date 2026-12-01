import versions from "./runtime-versions.json";

/** Versions shared by installation, managed paths, CI, and the Python readiness probe. */
export const WORKFLOW_ENGINE_VERSION = versions.workflowEngine;
export const ACETEAM_NODES_VERSION = versions.nodes;

export const WORKFLOW_ENGINE_SPEC = `aceteam-workflow-engine==${WORKFLOW_ENGINE_VERSION}`;
export const ACETEAM_NODES_SPEC = `aceteam-nodes[llm]==${ACETEAM_NODES_VERSION}`;
export const MANAGED_VENV_DIRNAME = `venv-workflow2-${WORKFLOW_ENGINE_VERSION.match(/rc\d+$/)?.[0] ?? WORKFLOW_ENGINE_VERSION}`;
