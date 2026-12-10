import { afterEach, describe, expect, it, vi } from "vitest";

import { initCommand } from "../../src/commands/init.js";
import * as output from "../../src/utils/output.js";
import { inspectProxyForInit, resolveProxyUpstream } from "../../src/utils/proxy.js";

describe("ace init proxy inspection", () => {
  it("checks an existing proxy before resolving agent base URLs", () => {
    const isRunning = vi.fn(() => true);
    const resolve = vi.fn(resolveProxyUpstream);
    const result = inspectProxyForInit(
      { OPENAI_BASE_URL: "http://localhost:8899/v1" },
      8899,
      { isRunning, resolve }
    );
    expect(isRunning).toHaveBeenCalledWith(8899);
    expect(resolve).not.toHaveBeenCalled();
    expect(result).toEqual({
      alreadyRunning: true, upstream: null, warning: null, error: null,
    });
  });

  it.each([
    { OPENAI_BASE_URL: "http://localhost:8899/v1" },
    { OPENAI_BASE_URL: "https://one.example/v1", ANTHROPIC_BASE_URL: "https://two.example/v1" },
  ])("warns and uses the default target for an unusable standard base URL", (env) => {
    const result = inspectProxyForInit(env, 8899, {
      isRunning: () => false,
      resolve: resolveProxyUpstream,
    });
    expect(result.alreadyRunning).toBe(false);
    expect(result.upstream).toBeNull();
    expect(result.warning).toContain("Ignoring agent base URL");
    expect(result.error).toBeNull();
  });

  it("treats an explicit upstream error as a startup error", () => {
    const result = inspectProxyForInit(
      { UPSTREAM_OPENAI_BASE_URL: "http://127.0.0.2:11434/v1" },
      8899,
      { isRunning: () => false, resolve: resolveProxyUpstream }
    );
    expect(result.upstream).toBeNull();
    expect(result.warning).toBeNull();
    expect(result.error).toContain("loopback");
  });

  it("selects a valid explicit upstream", () => {
    const result = inspectProxyForInit(
      {
        UPSTREAM_OPENAI_BASE_URL: "http://host.docker.internal:11434/v1",
        OPENAI_BASE_URL: "http://localhost:8899/v1",
      },
      8899,
      { isRunning: () => false, resolve: resolveProxyUpstream }
    );
    expect(result.upstream).toEqual({
      target: "http://host.docker.internal:11434", provider: "openai",
      sourceEnv: "UPSTREAM_OPENAI_BASE_URL",
    });
    expect(result.warning).toBeNull();
    expect(result.error).toBeNull();
  });
});

describe("ace init --proxy-upstream", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    // Commander keeps parsed option values on the shared command object.
    initCommand.setOptionValue("proxyUpstream", undefined);
    initCommand.setOptionValue("proxyUpstreamProvider", undefined);
  });

  it("documents the flags", () => {
    const flags = initCommand.options.map((o) => o.long);
    expect(flags).toEqual(expect.arrayContaining(["--proxy-upstream", "--proxy-upstream-provider"]));
  });

  it.each([
    [["--proxy-upstream", "https://user:pw@node.internal/v1"], "without credentials"],
    [["--proxy-upstream", "ftp://node.internal"], "HTTP or HTTPS"],
    [["--proxy-upstream", "http://localhost:11434/v1"], "loopback"],
    [["--proxy-upstream", "https://node.internal", "--proxy-upstream-provider", "gemini"], "must be openai or anthropic"],
    [["--proxy-upstream-provider", "anthropic"], "requires --proxy-upstream"],
  ])("stops with a clear error for %j before any setup step", async (argv, message) => {
    const errorSpy = vi.spyOn(output, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("exit"); }) as never);
    await expect(initCommand.parseAsync(argv, { from: "user" })).rejects.toThrow("exit");
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(message));
  });
});
