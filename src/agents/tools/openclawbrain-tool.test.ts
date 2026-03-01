import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createOpenClawBrainTool } from "./openclawbrain-tool.js";

describe("createOpenClawBrainTool", () => {
  it("creates tool with expected name and description", () => {
    const tool = createOpenClawBrainTool();

    expect(tool.name).toBe("openclawbrain");
    expect(tool.description).toBe(
      "Access OpenClawBrain daemon methods. Supports query/learn/inject/maintain/health/info/save/reload/correction/self_learn/self_correct/shutdown plus action=call for validated generic method calls.",
    );
  });

  it("routes to the agent-specific default socket when daemon is missing", async () => {
    const tool = createOpenClawBrainTool({ agentId: "pelican", timeoutMs: 200 });

    const result = await tool.execute("info-missing", { action: "info" });

    expect(result.details).toMatchObject({
      ok: false,
      action: "info",
    });
    const details = result.details as { error?: string };
    expect(details.error).toContain("OpenClawBrain request failed");
    expect(details.error).toContain(join(homedir(), ".openclawbrain", "pelican", "daemon.sock"));
  });

  it("action=call passes through method and params", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "openclawbrain-tool-"));
    const socketPath = join(tempDir, "daemon.sock");
    let received: { method?: string; params?: Record<string, unknown> } | null = null;

    const server = net.createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        const newlineIndex = buffer.indexOf("\n");
        if (newlineIndex === -1) {
          return;
        }
        const line = buffer.slice(0, newlineIndex).trim();
        if (!line) {
          return;
        }
        received = JSON.parse(line) as { method?: string; params?: Record<string, unknown> };
        socket.write(`${JSON.stringify({ ok: true, acknowledged: true })}\n`);
        socket.end();
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });

    try {
      const tool = createOpenClawBrainTool({ socketPath, timeoutMs: 500 });
      const result = await tool.execute("call-maintain", {
        action: "call",
        method: "maintain",
        params: { depth: 2, dryRun: true },
      });

      expect(received).toMatchObject({
        method: "maintain",
        params: { depth: 2, dryRun: true },
      });
      expect(result.details).toMatchObject({
        ok: true,
        acknowledged: true,
      });
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("requires explicit shutdown confirmation", async () => {
    const tool = createOpenClawBrainTool({ timeoutMs: 200 });
    await expect(tool.execute("shutdown", { action: "shutdown" })).rejects.toThrow(
      "shutdown requires confirm=shutdown",
    );
  });
});
