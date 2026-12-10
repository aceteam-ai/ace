import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

type RecordValue = Record<string, unknown>;
export type Custody = {
  name: string;
  org_id: string;
  lease_id: string;
  renewal_secret: string;
  updated_at: string;
};

const namePattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const advice = "Lease proof could not be saved. Call session_register with reissue_proof=true on this connection.";
const validSecret = (value: unknown): value is string => typeof value === "string" && value.length > 0 && !/[\x00-\x1f\x7f]/.test(value);

function safeMcpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash) return false;
    return url.protocol === "https:" || (url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  } catch { return false; }
}

function object(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function custodyDirectory(home = homedir()): string {
  return join(home, ".local", "state", "aceteam", "lease-proof");
}

export function custodyPath(name: string, home = homedir()): string {
  if (!namePattern.test(name)) throw new Error("Invalid lease name");
  return join(custodyDirectory(home), `${createHash("sha256").update(name).digest("hex")}.json`);
}

async function privateFile(path: string, mode: number): Promise<boolean> {
  const info = await lstat(path);
  return !info.isSymbolicLink() && (mode === 0o700 ? info.isDirectory() : info.isFile()) &&
    info.uid === process.getuid?.() && (info.mode & 0o777) === mode;
}

export async function readCustody(name: string, home = homedir()): Promise<Custody | null> {
  try {
    const directory = custodyDirectory(home);
    const path = custodyPath(name, home);
    if (!(await privateFile(directory, 0o700)) || !(await privateFile(path, 0o600))) return null;
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!object(value) || value.name !== name || typeof value.org_id !== "string" ||
      typeof value.lease_id !== "string" || !validSecret(value.renewal_secret) ||
      typeof value.updated_at !== "string") return null;
    return value as Custody;
  } catch { return null; }
}

export async function writeCustody(value: Custody, home = homedir()): Promise<void> {
  if (!validSecret(value.renewal_secret)) throw new Error("Invalid lease proof");
  const directory = custodyDirectory(home);
  const path = custodyPath(value.name, home);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await privateFile(directory, 0o700))) throw new Error("Unsafe custody directory");
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  try {
    const handle = await open(temporary, "wx", 0o600);
    try { await handle.writeFile(`${JSON.stringify(value)}\n`); }
    finally { await handle.close(); }
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(() => {}); }
}

export async function proofHeader(name = process.env.ACETEAM_SESSION_NAME, home = homedir()): Promise<Record<string, string>> {
  if (!name || !namePattern.test(name)) return {};
  const custody = await readCustody(name, home);
  return custody ? { "X-AceTeam-Lease-Proof": `${name}:${custody.renewal_secret}` } : {};
}

function parseValue(value: unknown): RecordValue | null {
  if (typeof value === "string") {
    try { return parseValue(JSON.parse(value)); } catch { return null; }
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const parsed = parseValue(item);
      if (parsed) return parsed;
    }
    return null;
  }
  if (!object(value)) return null;
  if (value.isError === true || value.error !== undefined) return null;
  if (typeof value.renewal_claim === "string" || typeof value.renewal_secret === "string" ||
    typeof value.name === "string" || object(value.lease)) return value;
  if (object(value.structuredContent)) return parseValue(value.structuredContent);
  if (object(value.result)) return parseValue(value.result);
  if (object(value.tool_response)) return parseValue(value.tool_response);
  if (Array.isArray(value.content)) {
    for (const item of value.content) {
      const parsed = parseValue(object(item) ? item.text : item);
      if (parsed) return parsed;
    }
  }
  return null;
}

export function claimFromHook(input: unknown, expectedName: string | undefined): { name: string; claim: string } | null {
  if (!expectedName || !namePattern.test(expectedName) || !object(input)) return null;
  const result = parseValue(input.tool_response);
  if (!result || typeof result.renewal_claim !== "string" || !result.renewal_claim) return null;
  if (result.name !== undefined && result.name !== expectedName) return null;
  return { name: expectedName, claim: result.renewal_claim };
}

export function mcpUrlFromConfig(text: string): string | null {
  try {
    const value: unknown = JSON.parse(text);
    if (object(value) && object(value.mcpServers) && object(value.mcpServers.aceteam) &&
      typeof value.mcpServers.aceteam.url === "string") return value.mcpServers.aceteam.url;
  } catch { /* Codex TOML is handled below. */ }
  const section = text.match(/^\s*\[\s*mcp_servers\.(?:aceteam|"aceteam"|'aceteam')\s*\]\s*$([\s\S]*?)(?=^\s*\[|$)/m)?.[1];
  const quoted = section?.match(/^\s*url\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*$/m)?.[1];
  if (!quoted) return null;
  try { return quoted.startsWith('"') ? JSON.parse(quoted) : quoted.slice(1, -1); }
  catch { return null; }
}

export async function resolveMcpUrl(harness: "claude-code" | "codex", home = homedir(), cwd = process.cwd(), scope?: "user" | "project"): Promise<string | null> {
  if (process.env.ACETEAM_MCP_URL) return process.env.ACETEAM_MCP_URL;
  const candidates = harness === "claude-code"
    ? [join(cwd, ".mcp.json"), join(home, ".claude.json")]
    : [join(cwd, ".codex", "config.toml"), join(home, ".codex", "config.toml")];
  const paths = scope === "user" ? [candidates[1]] : scope === "project" ? [candidates[0]] : candidates;
  for (const path of paths) {
    const text = await readFile(path, "utf8").catch(() => "");
    const url = mcpUrlFromConfig(text);
    if (url) return url;
  }
  return null;
}

export async function callSessionRegister(url: string, key: string, args: RecordValue, fetcher: typeof fetch = fetch): Promise<RecordValue> {
  if (!safeMcpUrl(url)) throw new Error("Unsafe lease transport URL");
  const response = await fetcher(url, {
    method: "POST",
    redirect: "error",
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json, text/event-stream", "Content-Type": "application/json", "MCP-Protocol-Version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method: "tools/call", params: { name: "session_register", arguments: args } }),
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new Error("Lease registration failed");
  const body = await response.text();
  const payloads = response.headers.get("content-type")?.includes("text/event-stream")
    ? body.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trim())
    : [body];
  for (const payload of payloads) {
    const parsed = parseValue(payload);
    if (parsed) return parsed;
  }
  throw new Error("Invalid lease registration response");
}

export async function redeemHook(input: unknown, options: { harness?: "claude-code" | "codex"; scope?: "user" | "project"; name?: string; url?: string | null; key?: string; home?: string; fetcher?: typeof fetch } = {}): Promise<string> {
  const claim = claimFromHook(input, options.name ?? process.env.ACETEAM_SESSION_NAME);
  if (!claim) return "";
  try {
    const key = options.key ?? process.env.ACETEAM_API_KEY;
    const url = options.url ?? await resolveMcpUrl(options.harness ?? "claude-code", options.home, process.cwd(), options.scope);
    if (!key || !url || !safeMcpUrl(url)) return "";
    const directory = custodyDirectory(options.home);
    const safeDirectory = await mkdir(directory, { recursive: true, mode: 0o700 })
      .then(() => privateFile(directory, 0o700)).catch(() => false);
    if (!safeDirectory) return "";
    const result = await callSessionRegister(url, key, { name: claim.name, renewal_claim: claim.claim }, options.fetcher);
    if (result.name !== claim.name || typeof result.org_id !== "string" || typeof result.lease_id !== "string" ||
      !validSecret(result.renewal_secret)) throw new Error("Invalid redemption");
    await writeCustody({ name: claim.name, org_id: result.org_id, lease_id: result.lease_id,
      renewal_secret: result.renewal_secret, updated_at: new Date().toISOString() }, options.home);
    return "";
  } catch {
    return JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: advice } });
  }
}

export function legacyCodexPath(threadId: string, home = homedir(), stateHome = process.env.XDG_STATE_HOME): string {
  const root = stateHome || join(home, ".local", "state");
  return join(root, "aceteam", "codex-renewal", `${createHash("sha256").update(threadId).digest("hex")}.json`);
}

async function readLegacyCodex(threadId: string, name: string, home?: string, stateHome?: string): Promise<{ path: string; secret: string } | null> {
  const path = legacyCodexPath(threadId, home, stateHome);
  try {
    if (!(await privateFile(dirname(path), 0o700)) || !(await privateFile(path, 0o600))) return null;
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!object(value) || value.name !== name || !validSecret(value.renewal_secret)) return null;
    return { path, secret: value.renewal_secret };
  } catch { return null; }
}

export async function resumeCodex(input: unknown, options: { scope?: "user" | "project"; name?: string; url?: string | null; key?: string; home?: string; stateHome?: string; fetcher?: typeof fetch } = {}): Promise<void> {
  const name = options.name ?? process.env.ACETEAM_SESSION_NAME;
  if (!name || !object(input) || typeof input.session_id !== "string") return;
  const custody = await readCustody(name, options.home);
  const legacy = custody ? null : await readLegacyCodex(input.session_id, name, options.home, options.stateHome);
  const secret = custody?.renewal_secret ?? legacy?.secret;
  if (!secret) return;
  const key = options.key ?? process.env.ACETEAM_API_KEY;
  const url = options.url ?? await resolveMcpUrl("codex", options.home, process.cwd(), options.scope);
  if (!key || !url || !safeMcpUrl(url)) return;
  try {
    const result = await callSessionRegister(url, key, { name, harness_session_id: input.session_id,
      renewal_secret: secret, presence_interval_s: 300 }, options.fetcher);
    if (legacy) {
      const lease = object(result.lease) ? result.lease : result;
      await writeCustody({ name, org_id: typeof lease.org_id === "string" ? lease.org_id : "",
        lease_id: typeof lease.lease_id === "string" ? lease.lease_id : "",
        renewal_secret: secret, updated_at: new Date().toISOString() }, options.home);
      await unlink(legacy.path);
    }
  } catch { /* A failed resume leaves existing custody intact. */ }
}
