import crypto from "crypto";
import type { ToolCall, ToolDescriptor, DispatchResult } from "./types";
import { RISK_POLICY } from "./types";
import { preCheck, recordOutcome, wrapUntrusted } from "./guards";

export type ToolExecutorFn = (
  args: Record<string, unknown>,
  call: ToolCall
) => Promise<{ data?: unknown; summary?: string } | unknown>;

interface PendingConfirmation {
  pendingId: string;
  call: ToolCall;
  createdAt: number;
}

const PENDING_TTL_MS = 5 * 60 * 1000;
const DEDUPE_TTL_MS = 60 * 1000;

export class ToolDispatcher {
  private readonly registry = new Map<string, ToolDescriptor>();
  private readonly executors = new Map<string, ToolExecutorFn>();
  private readonly cache = new Map<string, { expiresAt: number; category: string; result: DispatchResult }>();
  private readonly dedupe = new Map<string, number>();
  private readonly pending = new Map<string, PendingConfirmation>();
  private readonly lastCallAt = new Map<string, number>();

  register(descriptor: ToolDescriptor, executor: ToolExecutorFn): void {
    this.registry.set(descriptor.name, descriptor);
    this.executors.set(descriptor.name, executor);
  }

  private stableArgsKey(args: Record<string, unknown>): string {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(args || {}).sort()) {
      sorted[k] = args[k];
    }
    return JSON.stringify(sorted);
  }

  private computeDedupeKey(call: ToolCall): string {
    if (call.idempotencyKey) return call.idempotencyKey;
    const raw = `${call.tool}|${this.stableArgsKey(call.args)}`;
    return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 20);
  }

  private validateArgs(tool: ToolDescriptor, args: Record<string, unknown>): string | null {
    const schema = tool.inputSchema as {
      required?: string[];
      properties?: Record<string, { type?: string }>;
    };
    const required = Array.isArray(schema?.required) ? schema.required : [];
    for (const field of required) {
      if (args[field] === undefined || args[field] === null || args[field] === "") {
        return `Missing required parameter '${field}' for ${tool.name}.`;
      }
    }
    if (schema?.properties && typeof schema.properties === "object") {
      for (const [key, spec] of Object.entries(schema.properties)) {
        const val = args[key];
        if (val === undefined || val === null || !spec?.type) continue;
        const actual = Array.isArray(val) ? "array" : typeof val;
        if (spec.type === "integer" && (typeof val !== "number" || !Number.isInteger(val))) {
          return `Parameter '${key}' must be an integer.`;
        }
        if (spec.type !== "integer" && actual !== spec.type) {
          return `Parameter '${key}' must be of type '${spec.type}' (got '${actual}').`;
        }
      }
    }
    return null;
  }

  private pruneExpired(now: number): void {
    for (const [k, exp] of this.dedupe) {
      if (now >= exp) this.dedupe.delete(k);
    }
    for (const [k, entry] of this.cache) {
      if (now >= entry.expiresAt) this.cache.delete(k);
    }
    for (const [id, p] of this.pending) {
      if (now - p.createdAt > PENDING_TTL_MS) this.pending.delete(id);
    }
  }

  private mintPending(call: ToolCall, toolName: string, reason: string): DispatchResult {
    const pendingId = `pend_${crypto.randomBytes(6).toString("hex")}`;
    this.pending.set(pendingId, { pendingId, call, createdAt: Date.now() });
    return {
      ok: false,
      tool: toolName,
      errorType: "confirmation_needed",
      summary: reason,
      pendingId,
      retryable: false,
    };
  }

  private invalidateCategoryCache(category: string): void {
    for (const [k, entry] of this.cache) {
      if (entry.category === category) this.cache.delete(k);
    }
  }

  async confirm(pendingId: string): Promise<DispatchResult> {
    const entry = this.pending.get(pendingId);
    if (!entry || Date.now() - entry.createdAt > PENDING_TTL_MS) {
      this.pending.delete(pendingId);
      return {
        ok: false,
        tool: entry?.call.tool ?? "unknown",
        errorType: "validation",
        summary: "Confirmation expired or not found.",
        retryable: false,
      };
    }
    this.pending.delete(pendingId);
    return this.dispatch({ ...entry.call, provenance: "verified_user" }, true);
  }

  async dispatch(call: ToolCall, confirmed = false): Promise<DispatchResult> {
    const now = Date.now();
    this.pruneExpired(now);

    const tool = this.registry.get(call.tool);
    const exec = this.executors.get(call.tool);
    if (!tool || !exec) {
      return {
        ok: false,
        tool: call.tool,
        errorType: "validation",
        summary: `Unknown tool '${call.tool}'.`,
        retryable: false,
      };
    }

    const argErr = this.validateArgs(tool, call.args || {});
    if (argErr) {
      return {
        ok: false,
        tool: tool.name,
        errorType: "validation",
        summary: argErr,
        retryable: true,
        expectedSchema: tool.inputSchema,
      };
    }

    const guard = preCheck(call, tool, now);
    if (!guard.allowed) {
      if (guard.needsConfirmation) {
        if (!confirmed) {
          return this.mintPending(call, tool.name, guard.reason);
        }
      } else {
        return guard.result;
      }
    }

    const policy = RISK_POLICY[tool.riskLevel];
    if (!confirmed && policy.confirm === "always") {
      return this.mintPending(call, tool.name, `Destructive action '${tool.name}' requires explicit user confirmation.`);
    }

    const cacheKey = `${tool.name}|${this.stableArgsKey(call.args)}`;
    if (policy.cacheable && tool.cacheTtlMs > 0) {
      const hit = this.cache.get(cacheKey);
      if (hit && now < hit.expiresAt && hit.result.ok) {
        return { ...hit.result, cached: true };
      }
    }

    const dedupeKey = this.computeDedupeKey(call);
    if (policy.dedupe && this.dedupe.has(dedupeKey)) {
      return {
        ok: false,
        tool: tool.name,
        errorType: "duplicate",
        summary: `Skipped duplicate call to ${tool.name} within dedupe window.`,
        retryable: false,
      };
    }

    if (tool.cooldownMs > 0) {
      const prev = this.lastCallAt.get(tool.name) ?? 0;
      if (now - prev < tool.cooldownMs) {
        return {
          ok: false,
          tool: tool.name,
          errorType: "validation",
          summary: `${tool.name} is cooling down; wait a moment.`,
          retryable: true,
        };
      }
    }

    this.lastCallAt.set(tool.name, now);
    if (policy.dedupe) {
      this.dedupe.set(dedupeKey, now + DEDUPE_TTL_MS);
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("__DISPATCH_TIMEOUT__")), Math.max(100, tool.timeoutMs));
      });
      const rawOut = await Promise.race([exec(call.args || {}, call), timeoutPromise]);
      clearTimeout(timer);

      recordOutcome(tool.name, true, now);
      if (!policy.cacheable) {
        this.invalidateCategoryCache(tool.category);
      }

      const rawSummary =
        rawOut && typeof rawOut === "object" && "summary" in rawOut && typeof (rawOut as any).summary === "string"
          ? (rawOut as any).summary
          : typeof rawOut === "string"
            ? rawOut
            : JSON.stringify(rawOut ?? {});
      const data =
        rawOut && typeof rawOut === "object" && "data" in rawOut ? (rawOut as any).data : rawOut;

      const truncated =
        tool.maxResultChars > 0 && rawSummary.length > tool.maxResultChars
          ? `${rawSummary.slice(0, tool.maxResultChars)}... [truncated]`
          : rawSummary;
      const finalSummary = tool.untrustedOutput ? wrapUntrusted(truncated, tool.category) : truncated;

      const result: DispatchResult = { ok: true, tool: tool.name, summary: finalSummary, data };
      if (policy.cacheable && tool.cacheTtlMs > 0) {
        this.cache.set(cacheKey, {
          expiresAt: Date.now() + tool.cacheTtlMs,
          category: tool.category,
          result,
        });
      }
      return result;
    } catch (err: any) {
      clearTimeout(timer);
      const msg = String(err?.message ?? err);
      const isTimeout = msg === "__DISPATCH_TIMEOUT__";
      recordOutcome(tool.name, false, Date.now());

      if (isTimeout && !policy.autoRetry) {
        return {
          ok: false,
          tool: tool.name,
          errorType: "unknown_outcome",
          summary: `${tool.name} timed out after ${tool.timeoutMs}ms; outcome is unknown — do NOT auto-retry.`,
          retryable: false,
        };
      }
      return {
        ok: false,
        tool: tool.name,
        errorType: isTimeout ? "timeout" : "upstream",
        summary: isTimeout ? `${tool.name} timed out after ${tool.timeoutMs}ms.` : `${tool.name} failed: ${msg.slice(0, 180)}`,
        retryable: policy.autoRetry,
      };
    }
  }
}
