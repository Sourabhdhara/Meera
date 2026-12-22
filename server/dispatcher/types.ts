/**
 * Canonical types & risk policy table for MEERA's isolated Universal Tool Dispatcher.
 * Zero external dependencies — pure TypeScript.
 */

export type Brain = "meera" | "qwen" | "ben";
export type RiskLevel = "read" | "write" | "external" | "destructive";
export type Provenance = "verified_user" | "brain_summary" | "inferred";

export interface ToolDescriptor {
  name: string;
  description: string;
  aliases: string[];                    // Hinglish/ASR triggers: ["bhej de", "bol de"]
  category: string;                     // "whatsapp" | "gmail" | "github" | "desktop" | ...
  riskLevel: RiskLevel;
  allowedBrains: Brain[];
  inputSchema: Record<string, unknown>; // JSON Schema (required, properties)
  timeoutMs: number;
  cooldownMs: number;                   // min gap between calls, 0 = none
  maxResultChars: number;               // truncate before LLM sees it
  cacheTtlMs: number;                   // read tools only, 0 = no cache
  untrustedOutput: boolean;             // true for WhatsApp/Gmail/YouTube/web reads
}

export interface ToolCall {
  tool: string;
  args: Record<string, unknown>;
  brain: Brain;
  provenance: Provenance;               // where did this instruction originate?
  relayId?: string;                     // set when one brain relays to another
  idempotencyKey?: string;              // caller may supply, else dispatcher hashes
}

export type DispatchErrorType =
  | "validation"
  | "permission"
  | "disabled"
  | "circuit_open"
  | "duplicate"
  | "timeout"
  | "upstream"
  | "unknown_outcome";

export type DispatchResult =
  | { ok: true; tool: string; summary: string; data?: unknown; cached?: boolean }
  | {
      ok: false;
      tool: string;
      errorType: "confirmation_needed";
      summary: string;
      pendingId: string;
      retryable: false;
    }
  | {
      ok: false;
      tool: string;
      errorType: DispatchErrorType;
      summary: string;
      retryable: boolean;
      expectedSchema?: Record<string, unknown>;
      diagnosis?: string;
    };

export const RISK_POLICY: Record<
  RiskLevel,
  {
    confirm: "never" | "new_recipient" | "always";
    dedupe: boolean;
    cacheable: boolean;
    autoRetry: boolean;
  }
> = {
  read:        { confirm: "never",         dedupe: false, cacheable: true,  autoRetry: true  },
  write:       { confirm: "never",         dedupe: true,  cacheable: false, autoRetry: false },
  external:    { confirm: "new_recipient", dedupe: true,  cacheable: false, autoRetry: false },
  destructive: { confirm: "always",        dedupe: true,  cacheable: false, autoRetry: false },
};
