import { randomUUID } from "node:crypto";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { stringEnum } from "../schema/typebox.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readNumberParam, readStringParam } from "./common.js";

const OPENCLAWBRAIN_METHODS = [
  "query",
  "learn",
  "inject",
  "maintain",
  "health",
  "info",
  "save",
  "reload",
  "correction",
  "self_learn",
  "self_correct",
  "shutdown",
] as const;
const OPENCLAWBRAIN_ACTIONS = [...OPENCLAWBRAIN_METHODS, "call"] as const;
const SELF_LEARN_TYPES = ["CORRECTION", "TEACHING"] as const;
const OPENCLAWBRAIN_METHOD_SET = new Set<string>(OPENCLAWBRAIN_METHODS);

type OpenClawBrainMethod = (typeof OPENCLAWBRAIN_METHODS)[number];
type OpenClawBrainAction = (typeof OPENCLAWBRAIN_ACTIONS)[number];

const OpenClawBrainToolSchema = Type.Object({
  action: stringEnum(OPENCLAWBRAIN_ACTIONS),
  method: Type.Optional(Type.String()),
  params: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  confirm: Type.Optional(Type.String()),
  query: Type.Optional(Type.String()),
  chat_id: Type.Optional(Type.String()),
  top_k: Type.Optional(Type.Number()),
  outcome: Type.Optional(Type.Number()),
  content: Type.Optional(Type.String()),
  lookback: Type.Optional(Type.Number()),
  fired_ids: Type.Optional(Type.String()),
  type: Type.Optional(stringEnum(SELF_LEARN_TYPES)),
});

function resolveSocketPath(options?: { agentId?: string; socketPath?: string }): string {
  const explicitPath = options?.socketPath?.trim();
  if (explicitPath) {
    return explicitPath;
  }
  const agentId = options?.agentId?.trim() || "main";
  return join(homedir(), ".openclawbrain", agentId, "daemon.sock");
}

function buildUnavailableError(socketPath: string, err: unknown): string {
  const error = err instanceof Error ? err : new Error(String(err));
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ECONNREFUSED") {
    return `OpenClawBrain daemon unavailable at ${socketPath}. Start the daemon and retry.`;
  }
  if (code) {
    return `OpenClawBrain request failed (${code}) at ${socketPath}: ${error.message}`;
  }
  return `OpenClawBrain request failed at ${socketPath}: ${error.message}`;
}

async function requestOpenClawBrain(params: {
  socketPath: string;
  timeoutMs: number;
  method: OpenClawBrainMethod;
  methodParams: Record<string, unknown>;
}): Promise<unknown> {
  const { socketPath, timeoutMs, method, methodParams } = params;
  const payload = JSON.stringify({
    id: randomUUID(),
    method,
    params: methodParams,
  });

  return await new Promise((resolve, reject) => {
    const client = new net.Socket();
    let settled = false;
    let buffer = "";

    const finish = (cb: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        client.destroy();
      } catch {
        // ignore
      }
      cb();
    };

    const timer = setTimeout(() => {
      finish(() => reject(new Error(`OpenClawBrain request timed out after ${timeoutMs}ms.`)));
    }, timeoutMs);

    client.once("error", (err) => {
      finish(() => reject(err));
    });

    client.once("end", () => {
      finish(() => reject(new Error("OpenClawBrain daemon closed the socket without a response.")));
    });

    client.connect(socketPath, () => {
      client.write(`${payload}\n`);
    });

    client.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) {
        return;
      }
      const line = buffer.slice(0, newlineIndex).trim();
      if (!line) {
        return;
      }
      try {
        const parsed = JSON.parse(line) as unknown;
        finish(() => resolve(parsed));
      } catch {
        finish(() => reject(new Error("OpenClawBrain daemon returned malformed NDJSON.")));
      }
    });
  });
}

export function createOpenClawBrainTool(options?: {
  agentId?: string;
  socketPath?: string;
  timeoutMs?: number;
}): AnyAgentTool {
  const socketPath = resolveSocketPath(options);
  const timeoutMs =
    typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
      ? Math.max(100, Math.floor(options.timeoutMs))
      : 10_000;

  return {
    label: "OpenClawBrain",
    name: "openclawbrain",
    description:
      "Access OpenClawBrain daemon methods. Supports query/learn/inject/maintain/health/info/save/reload/correction/self_learn/self_correct/shutdown plus action=call for validated generic method calls.",
    parameters: OpenClawBrainToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const action = readStringParam(params, "action", { required: true }) as OpenClawBrainAction;

      const readGenericParams = (): Record<string, unknown> => {
        const raw = params.params;
        if (raw === undefined) {
          return {};
        }
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          throw new Error("params must be an object");
        }
        return { ...(raw as Record<string, unknown>) };
      };

      const ensureShutdownConfirm = () => {
        const confirm = readStringParam(params, "confirm", { allowEmpty: true });
        if (confirm !== "shutdown") {
          throw new Error("shutdown requires confirm=shutdown");
        }
      };

      let method: OpenClawBrainMethod;
      let methodParams: Record<string, unknown>;
      if (action === "call") {
        const requestedMethod = readStringParam(params, "method", { required: true });
        if (!OPENCLAWBRAIN_METHOD_SET.has(requestedMethod)) {
          throw new Error(`method must be one of: ${OPENCLAWBRAIN_METHODS.join(", ")}`);
        }
        method = requestedMethod as OpenClawBrainMethod;
        methodParams = readGenericParams();
        if (method === "shutdown") {
          ensureShutdownConfirm();
        }
      } else if (action === "query") {
        method = "query";
        methodParams = {};
        methodParams.query = readStringParam(params, "query", { required: true });
        const chatId = readStringParam(params, "chat_id");
        const topK = readNumberParam(params, "top_k", { integer: true });
        if (chatId) {
          methodParams.chat_id = chatId;
        }
        if (topK !== undefined) {
          methodParams.top_k = topK;
        }
      } else if (action === "correction") {
        method = "correction";
        methodParams = {};
        methodParams.chat_id = readStringParam(params, "chat_id", { required: true });
        methodParams.outcome = readNumberParam(params, "outcome") ?? -1;
        const content = readStringParam(params, "content");
        const lookback = readNumberParam(params, "lookback", { integer: true });
        if (content) {
          methodParams.content = content;
        }
        if (lookback !== undefined) {
          methodParams.lookback = lookback;
        }
      } else if (action === "self_learn") {
        method = "self_learn";
        methodParams = {};
        methodParams.content = readStringParam(params, "content", { required: true });
        methodParams.outcome = readNumberParam(params, "outcome", { required: true });
        const firedIds = readStringParam(params, "fired_ids");
        const type = readStringParam(params, "type");
        if (firedIds) {
          methodParams.fired_ids = firedIds;
        }
        if (type) {
          if (type !== "CORRECTION" && type !== "TEACHING") {
            throw new Error("type must be CORRECTION or TEACHING");
          }
          methodParams.type = type;
        }
      } else if (action === "self_correct") {
        method = "self_correct";
        methodParams = {};
        const content = readStringParam(params, "content");
        const outcome = readNumberParam(params, "outcome");
        const lookback = readNumberParam(params, "lookback", { integer: true });
        if (content) {
          methodParams.content = content;
        }
        if (outcome !== undefined) {
          methodParams.outcome = outcome;
        }
        if (lookback !== undefined) {
          methodParams.lookback = lookback;
        }
      } else if (
        action === "learn" ||
        action === "inject" ||
        action === "maintain" ||
        action === "health" ||
        action === "info" ||
        action === "save" ||
        action === "reload"
      ) {
        method = action;
        methodParams = readGenericParams();
      } else if (action === "shutdown") {
        ensureShutdownConfirm();
        method = "shutdown";
        methodParams = readGenericParams();
      } else {
        throw new Error("Unknown action");
      }

      try {
        const result = await requestOpenClawBrain({
          socketPath,
          timeoutMs,
          method,
          methodParams,
        });
        return jsonResult(result);
      } catch (err) {
        return jsonResult({
          ok: false,
          action: method,
          error: buildUnavailableError(socketPath, err),
        });
      }
    },
  };
}
