import { afterEach, describe, expect, it, vi } from "vitest";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServer } from "node:http";
import { custodyDirectory, custodyPath, legacyCodexPath, proofHeader, readCustody, redeemHook, resolveMcpUrl, resumeCodex, writeCustody } from "../../src/commands/lease-custody.js";
import { installHooks, uninstallHooks } from "../../src/commands/hooks.js";

const homes: string[] = [];
async function home() { const value = await mkdtemp(join(tmpdir(), "ace-proof-test-")); homes.push(value); return value; }
afterEach(async () => { for (const value of homes.splice(0)) await rm(value, { recursive: true, force: true }); });

describe("lease custody", () => {
  const record = { name: "sample-lane", org_id: "org-1", lease_id: "lease-1", renewal_secret: "private-example-value", updated_at: "2026-01-01T00:00:00Z" };

  it("prints no proof without a valid name, file, owner or private modes", async () => {
    const root = await home();
    expect(await proofHeader(undefined, root)).toEqual({});
    expect(await proofHeader("../bad", root)).toEqual({});
    expect(await proofHeader(record.name, root)).toEqual({});
    await writeCustody(record, root);
    expect((await lstat(custodyDirectory(root))).mode & 0o777).toBe(0o700);
    expect((await lstat(custodyPath(record.name, root))).mode & 0o777).toBe(0o600);
    expect(await proofHeader(record.name, root)).toEqual({ "X-AceTeam-Lease-Proof": `${record.name}:${record.renewal_secret}` });
    await chmod(custodyPath(record.name, root), 0o644);
    expect(await proofHeader(record.name, root)).toEqual({});
    await chmod(custodyPath(record.name, root), 0o600);
    await chmod(custodyDirectory(root), 0o755);
    expect(await proofHeader(record.name, root)).toEqual({});
  });

  it("atomically replaces one name-keyed secret without leaving temporary files", async () => {
    const root = await home();
    await writeCustody(record, root);
    const replacement = { ...record, renewal_secret: "new-private-value" };
    await writeCustody(replacement, root);
    expect(await readCustody(record.name, root)).toEqual(replacement);
    expect(await readdir(custodyDirectory(root))).toEqual([custodyPath(record.name, root).split("/").at(-1)]);
    expect(await readFile(custodyPath(record.name, root), "utf8")).not.toContain(record.renewal_secret);
  });

  it("refuses symlinked and foreign-owned custody without emitting a proof", async () => {
    const root = await home();
    await writeCustody(record, root);
    const file = custodyPath(record.name, root);
    const copy = join(root, "copy.json");
    await writeFile(copy, JSON.stringify(record), { mode: 0o600 });
    await rm(file);
    await symlink(copy, file);
    expect(await proofHeader(record.name, root)).toEqual({});
    await rm(file);
    await writeCustody(record, root);
    const uid = process.getuid?.();
    if (uid !== undefined) {
      const owner = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
      try { expect(await proofHeader(record.name, root)).toEqual({}); }
      finally { owner.mockRestore(); }
    }
    await rm(file);
    await rmdir(custodyDirectory(root));
    await symlink(root, custodyDirectory(root), "dir");
    expect(await proofHeader(record.name, root)).toEqual({});
  });

  it("rejects control characters before writing and when reading an existing proof", async () => {
    const root = await home();
    await expect(writeCustody({ ...record, renewal_secret: "bad\r\nheader" }, root)).rejects.toThrow("Invalid lease proof");
    await writeCustody(record, root);
    await writeFile(custodyPath(record.name, root), JSON.stringify({ ...record, renewal_secret: "bad\r\nheader" }), { mode: 0o600 });
    expect(await proofHeader(record.name, root)).toEqual({});
  });

  it("redeems a claim through a fake MCP server and never prints the secret", async () => {
    const root = await home();
    const received: unknown[] = [];
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      received.push({ auth: request.headers.authorization, body: JSON.parse(body) });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: "reply", result: { content: [{ type: "text", text: JSON.stringify(record) }] } }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test server address");
      const input = { tool_response: { content: [{ type: "text", text: JSON.stringify({ name: record.name, renewal_claim: "single-use-code" }) }] } };
      const output = await redeemHook(input, { name: record.name, home: root, key: "test-key", url: `http://127.0.0.1:${address.port}/mcp` });
      expect(output).toBe("");
      expect(received).toMatchObject([{ auth: "Bearer test-key", body: { method: "tools/call", params: { name: "session_register", arguments: { name: record.name, renewal_claim: "single-use-code" } } } }]);
      expect(await readCustody(record.name, root)).toMatchObject({ renewal_secret: record.renewal_secret });
    } finally { server.close(); }
  });

  it("preserves prior custody on redemption failure and emits only static recovery advice", async () => {
    const root = await home();
    await writeCustody(record, root);
    const output = await redeemHook({ tool_response: { renewal_claim: "expired-code", name: record.name } }, {
      name: record.name, home: root, key: "test-key", url: "https://example.test/mcp",
      fetcher: async () => new Response("expired", { status: 409 }),
    });
    expect(output).toContain("reissue_proof=true");
    expect(output).not.toContain(record.renewal_secret);
    expect(output).not.toContain("expired-code");
    expect(await readCustody(record.name, root)).toEqual(record);
    expect(await redeemHook({ tool_response: {} }, { name: record.name, home: root })).toBe("");
  });

  it("does not spend a claim when transport or custody is unsafe", async () => {
    const root = await home();
    const input = { tool_response: { renewal_claim: "single-use-code", name: record.name } };
    let calls = 0;
    const fetcher = async () => { calls += 1; throw new Error("Unexpected request"); };
    expect(await redeemHook(input, { name: record.name, home: root, key: "", url: "https://example.test/mcp", fetcher })).toBe("");
    expect(await redeemHook(input, { name: record.name, home: root, key: "test-key", url: "http://example.test/mcp", fetcher })).toBe("");
    await mkdir(custodyDirectory(root), { recursive: true, mode: 0o700 });
    await chmod(custodyDirectory(root), 0o755);
    expect(await redeemHook(input, { name: record.name, home: root, key: "test-key", url: "https://example.test/mcp", fetcher })).toBe("");
    expect(calls).toBe(0);
  });

  it("refuses redirects before sending a claim to another origin", async () => {
    const root = await home();
    let forwarded = 0;
    const target = createServer((_request, response) => { forwarded += 1; response.end(); });
    await new Promise<void>(resolve => target.listen(0, "127.0.0.1", resolve));
    const targetAddress = target.address();
    if (!targetAddress || typeof targetAddress === "string") throw new Error("Missing target address");
    const redirect = createServer((_request, response) => {
      response.writeHead(307, { location: `http://127.0.0.1:${targetAddress.port}/mcp` });
      response.end();
    });
    await new Promise<void>(resolve => redirect.listen(0, "127.0.0.1", resolve));
    try {
      const address = redirect.address();
      if (!address || typeof address === "string") throw new Error("Missing redirect address");
      const output = await redeemHook({ tool_response: { renewal_claim: "single-use-code", name: record.name } }, {
        name: record.name, home: root, key: "test-key", url: `http://127.0.0.1:${address.port}/mcp`,
      });
      expect(output).toContain("reissue_proof=true");
      expect(forwarded).toBe(0);
      expect(await readCustody(record.name, root)).toBeNull();
    } finally { redirect.close(); target.close(); }
  });

  it("uses one transport-less Codex registration when custody exists", async () => {
    const root = await home();
    await writeCustody(record, root);
    const calls: unknown[] = [];
    await resumeCodex({ session_id: "thread-1" }, { name: record.name, home: root, key: "test-key", url: "https://example.test/mcp",
      fetcher: async (_url, init) => { calls.push(JSON.parse(String(init?.body))); return new Response(JSON.stringify({ result: { content: [{ text: JSON.stringify({ name: record.name }) }] } }), { status: 200 }); },
    });
    expect(calls).toMatchObject([{ params: { name: "session_register", arguments: { name: record.name, harness_session_id: "thread-1", renewal_secret: record.renewal_secret } } }]);
  });

  it("migrates private thread-keyed Codex custody only after a successful rebind", async () => {
    const root = await home();
    const stateHome = join(root, "state");
    const oldPath = legacyCodexPath("thread-1", root, stateHome);
    await mkdir(dirname(oldPath), { recursive: true, mode: 0o700 });
    await writeFile(oldPath, JSON.stringify({ name: record.name, renewal_secret: record.renewal_secret }), { mode: 0o600 });
    const options = { name: record.name, home: root, stateHome, key: "test-key", url: "https://example.test/mcp" };
    await resumeCodex({ session_id: "thread-1" }, { ...options, fetcher: async () => new Response("refused", { status: 409 }) });
    expect(await readFile(oldPath, "utf8")).toContain(record.renewal_secret);
    expect(await readCustody(record.name, root)).toBeNull();
    await resumeCodex({ session_id: "thread-1" }, { ...options, fetcher: async () => new Response(JSON.stringify({ result: { content: [{ text: JSON.stringify({ lease: { org_id: record.org_id, lease_id: record.lease_id } }) }] } }), { status: 200 }) });
    expect(await readCustody(record.name, root)).toMatchObject({ name: record.name, org_id: record.org_id, lease_id: record.lease_id, renewal_secret: record.renewal_secret });
    await expect(readFile(oldPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not read or delete a symlinked legacy Codex file", async () => {
    const root = await home();
    const stateHome = join(root, "state");
    const oldPath = legacyCodexPath("thread-1", root, stateHome);
    await mkdir(dirname(oldPath), { recursive: true, mode: 0o700 });
    const copy = join(root, "old-copy.json");
    await writeFile(copy, JSON.stringify({ name: record.name, renewal_secret: record.renewal_secret }), { mode: 0o600 });
    await symlink(copy, oldPath);
    let calls = 0;
    await resumeCodex({ session_id: "thread-1" }, { name: record.name, home: root, stateHome,
      key: "test-key", url: "https://example.test/mcp", fetcher: async () => { calls += 1; throw new Error("Unexpected request"); } });
    expect(calls).toBe(0);
    expect((await lstat(oldPath)).isSymbolicLink()).toBe(true);
    expect(await readCustody(record.name, root)).toBeNull();
  });

  it("installs and removes only the owned Claude headersHelper", async () => {
    const root = await home();
    const path = join(root, ".claude.json");
    const original = { mcpServers: { aceteam: { type: "http", url: "https://example.test/mcp", headers: { "X-Other": "keep" }, oauth: { state: "keep" } } } };
    await writeFile(path, JSON.stringify(original), { mode: 0o600 });
    const preview = await installHooks("claude-code", "user", undefined, root, root, true);
    expect(preview.join("\n")).toContain("set aceteam headersHelper (dry-run)");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(original);
    await installHooks("claude-code", "user", undefined, root, root);
    const installed = JSON.parse(await readFile(path, "utf8"));
    expect(installed.mcpServers.aceteam).toMatchObject(original.mcpServers.aceteam);
    expect(installed.mcpServers.aceteam.headersHelper).toContain("hooks proof-header");
    expect((await installHooks("claude-code", "user", undefined, root, root)).join("\n")).toContain("no changes");
    await uninstallHooks("claude-code", "user", root, root);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(original);
  });

  it("resolves the MCP URL from the installed scope", async () => {
    const root = await home();
    const project = join(root, "project");
    await mkdir(project);
    await writeFile(join(root, ".claude.json"), JSON.stringify({ mcpServers: { aceteam: { type: "http", url: "https://user.example.test/mcp" } } }));
    await writeFile(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { aceteam: { type: "http", url: "https://project.example.test/mcp" } } }));
    expect(await resolveMcpUrl("claude-code", root, project, "user")).toBe("https://user.example.test/mcp");
    expect(await resolveMcpUrl("claude-code", root, project, "project")).toBe("https://project.example.test/mcp");
  });
});
