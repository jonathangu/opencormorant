import { describe, expect, it } from "vitest";
import { createOpenClawBrainTool } from "./openclawbrain-tool.js";

describe("createOpenClawBrainTool", () => {
  it("creates tool with expected name and description", () => {
    const tool = createOpenClawBrainTool();

    expect(tool.name).toBe("openclawbrain");
    expect(tool.description).toBe(
      "Query or teach the OpenClawBrain memory graph. Actions: query, correction, self_learn, info.",
    );
  });

  it("returns a graceful error when daemon socket is missing", async () => {
    const missingSocketPath = `/tmp/openclawbrain-missing-${Date.now()}-${Math.random().toString(16).slice(2)}.sock`;
    const tool = createOpenClawBrainTool({ socketPath: missingSocketPath, timeoutMs: 200 });

    const result = await tool.execute("info-missing", { action: "info" });

    expect(result.details).toMatchObject({
      ok: false,
      action: "info",
    });
    const details = result.details as { error?: string };
    expect(details.error).toContain("OpenClawBrain daemon unavailable");
    expect(details.error).toContain(missingSocketPath);
  });
});
