import { GoogleGenAI, Modality, LiveServerMessage } from "@google/genai";
import { keyMultiplexer } from "./key_vault";

export interface WhatsAppWorkerDeps {
  ai: GoogleGenAI;
  getWorkerApiKey?: () => string | undefined;
  getSystemInstruction: () => Promise<string>;
  getToolDeclarations: () => any[];
  executeToolCall: (name: string, args: any, ctx?: { prompt?: string }) => Promise<any>;
  getSpeechVoiceName: () => string;
  logTrace: (event: string, data?: Record<string, any>) => void;
  logError: (msg: string) => void;
}

const MAX_TURN_WAIT_MS = 22000;
const POST_ACTION_GRACE_MS = 4000;

/**
 * Isolated Gemini Live worker dedicated solely to incoming/background WhatsApp chats.
 * Runs completely separate from the voice-call Live session so incoming third-party
 * messages never collide with the user's mic stream, while escalating aloud via
 * `ask_user_about_whatsapp` only when user input is genuinely required.
 */
export class WhatsAppIsolatedWorker {
  private readonly deps: WhatsAppWorkerDeps;
  private session: any = null;
  private connectPromise: Promise<any> | null = null;
  private disposed = false;
  private goAwayPending = false;
  private activeTurnFinish: (() => void) | null = null;
  private activeTurnPostToolTimer: NodeJS.Timeout | null = null;
  private activeToolCount = 0;
  private turnToolCallsCount = 0;
  private currentPromptText = "";
  private currentTurnOutputText = "";
  private pendingSyncNotes: string[] = [];
  private queue: Promise<any> = Promise.resolve();

  constructor(deps: WhatsAppWorkerDeps) {
    this.deps = deps;
  }

  hasActiveSession(): boolean {
    return Boolean(!this.disposed && this.session && !this.goAwayPending);
  }

  enqueue(promptText: string): Promise<string> {
    if (this.disposed || !promptText.trim()) return Promise.resolve("");
    const run = this.queue
      .then(() => this.runTurn(promptText))
      .catch((err: any) => {
        this.deps.logError(`WA_WORKER queue error: ${err?.message || err}`);
        return "";
      });
    this.queue = run;
    return run;
  }

  /**
   * Queues compact sync updates safely in memory and injects them atomically into Qwen's
   * very next active turn without risking turnComplete=false Live WebSocket protocol errors.
   */
  enqueueContextSync(syncText: string): Promise<void> {
    const clean = String(syncText || "").trim();
    if (this.disposed || !clean || !this.session || this.goAwayPending) {
      return Promise.resolve();
    }
    this.pendingSyncNotes.push(clean);
    if (this.pendingSyncNotes.length > 10) this.pendingSyncNotes.shift();
    this.deps.logTrace("WA_WORKER_CONTEXT_SYNCED", { preview: clean.slice(0, 120) });
    return Promise.resolve();
  }

  resetSession(): void {
    const old = this.session;
    this.session = null;
    this.goAwayPending = false;
    this.pendingSyncNotes = [];
    keyMultiplexer.releaseHold("brain2:qwen");
    if (old) {
      try { old.close(); } catch { }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.activeTurnPostToolTimer) {
      clearTimeout(this.activeTurnPostToolTimer);
      this.activeTurnPostToolTimer = null;
    }
    if (this.activeTurnFinish) {
      const done = this.activeTurnFinish;
      this.activeTurnFinish = null;
      done();
    }
    this.resetSession();
  }

  private async ensureSession(): Promise<any> {
    if (this.disposed) throw new Error("WhatsApp worker disposed.");
    if (this.session && !this.goAwayPending) return this.session;
    if (this.goAwayPending) {
      this.resetSession();
    }
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = (async () => {
      const systemInstruction = await this.deps.getSystemInstruction();
      const tools = this.deps.getToolDeclarations();
      const voiceName = this.deps.getSpeechVoiceName() || "Despina";

      let sess: any = null;
      sess = await this.deps.ai.live.connect({
        model: "gemini-3.1-flash-live-preview",
        config: {
          responseModalities: [Modality.AUDIO],
          outputAudioTranscription: {},
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName } }
          },
          systemInstruction,
          contextWindowCompression: { slidingWindow: {} },
          tools: tools.length > 0 ? [{ functionDeclarations: tools }] : []
        },
        callbacks: {
          onmessage: async (message: LiveServerMessage) => {
            if ((message as any)?.goAway) {
              this.goAwayPending = true;
            }
            const outTransText = (message.serverContent as any)?.outputTranscription?.text;
            if (typeof outTransText === "string" && outTransText.trim()) {
              this.currentTurnOutputText += outTransText;
            }
            // Discard spoken audio — WhatsApp worker stays silent on speakers.
            const calls = message.toolCall?.functionCalls || [];
            if (calls.length > 0 && this.session) {
              this.turnToolCallsCount += calls.length;
              if (this.activeTurnPostToolTimer) {
                clearTimeout(this.activeTurnPostToolTimer);
                this.activeTurnPostToolTimer = null;
              }
              this.activeToolCount += calls.length;
              const responses: Array<{ id?: string; name?: string; response: any }> = [];
              let performedTerminalAction = false;
              for (const fc of calls) {
                const toolName = String(fc.name || "");
                try {
                  const output = await this.deps.executeToolCall(toolName, fc.args || {}, { prompt: this.currentPromptText });
                  responses.push({ id: fc.id, name: toolName, response: output });
                  if (
                    toolName === "stay_silent" ||
                    toolName === "ask_user_about_whatsapp" ||
                    (toolName.startsWith("mcp_whatsapp_whatsapp_send_") && !output?.isError) ||
                    toolName === "mcp_whatsapp_whatsapp_react_message"
                  ) {
                    performedTerminalAction = true;
                  }
                } catch (err: any) {
                  responses.push({
                    id: fc.id,
                    name: toolName,
                    response: { ok: false, error: err?.message || String(err) }
                  });
                } finally {
                  this.activeToolCount = Math.max(0, this.activeToolCount - 1);
                }
              }
              try {
                if (this.session) {
                  this.session.sendToolResponse({ functionResponses: responses });
                }
              } catch (sendErr: any) {
                this.deps.logError(`WA_WORKER toolResponse send failed: ${sendErr?.message || sendErr}`);
              }
              if (performedTerminalAction && this.activeToolCount === 0 && this.activeTurnFinish) {
                if (this.activeTurnPostToolTimer) clearTimeout(this.activeTurnPostToolTimer);
                this.activeTurnPostToolTimer = setTimeout(() => {
                  if (this.activeToolCount === 0 && this.activeTurnFinish) {
                    const done = this.activeTurnFinish;
                    this.activeTurnFinish = null;
                    done();
                  }
                }, POST_ACTION_GRACE_MS);
              }
            }

            if (message.serverContent?.turnComplete && this.activeToolCount === 0 && this.activeTurnFinish) {
              if (this.turnToolCallsCount === 0) {
                this.deps.logTrace("WA_WORKER_NO_TOOL", { promptPreview: this.currentPromptText.slice(0, 80) });
              }
              const done = this.activeTurnFinish;
              this.activeTurnFinish = null;
              done();
            }
          },
          onclose: (ev: any) => {
            if (this.session === sess) {
              this.session = null;
              keyMultiplexer.releaseHold("brain2:qwen");
            }
            this.deps.logTrace("WA_WORKER_CLOSED", { code: ev?.code, reason: ev?.reason || "" });
            if (this.activeTurnFinish) {
              const done = this.activeTurnFinish;
              this.activeTurnFinish = null;
              done();
            }
          },
          onerror: (err: any) => {
            this.deps.logError(`WA_WORKER live error: ${err?.message || err}`);
          }
        }
      });

      this.session = sess;
      this.goAwayPending = false;
      keyMultiplexer.setPinnedHold("brain2:qwen", this.deps.getWorkerApiKey?.());
      this.deps.logTrace("WA_WORKER_CONNECTED", { toolCount: tools.length });
      return sess;
    })();

    try {
      return await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  private async runTurn(promptText: string): Promise<string> {
    if (this.disposed) return "";
    const drainedNotes = this.pendingSyncNotes.splice(0);
    const composedPrompt = drainedNotes.length > 0
      ? `[RECENT MEERA SYNC UPDATES:\n${drainedNotes.join("\n")}\n]\n\n${promptText}`
      : promptText;
    this.currentPromptText = composedPrompt;
    this.currentTurnOutputText = "";
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        let sess: any;
        try {
          sess = await this.ensureSession();
        } catch (connErr: any) {
          this.deps.logError(`WA_WORKER connect attempt ${attempt + 1} failed: ${connErr?.message || connErr}`);
          this.resetSession();
          if (attempt === 1) return "";
          continue;
        }

        this.currentTurnOutputText = "";
        const ok = await new Promise<boolean>((resolve) => {
          let settled = false;
          const finish = (success = true) => {
            if (settled) return;
            settled = true;
            clearTimeout(turnTimeout);
            if (this.activeTurnPostToolTimer) {
              clearTimeout(this.activeTurnPostToolTimer);
              this.activeTurnPostToolTimer = null;
            }
            if (this.activeTurnFinish === onDone) this.activeTurnFinish = null;
            resolve(success);
          };
          const onDone = () => finish(true);
          const turnTimeout = setTimeout(() => {
            this.deps.logTrace("WA_WORKER_TURN_TIMEOUT", { promptPreview: promptText.slice(0, 80) });
            finish(true);
          }, MAX_TURN_WAIT_MS);
          this.activeTurnFinish = onDone;

          try {
            this.turnToolCallsCount = 0;
            sess.sendClientContent({
              turns: [{ role: "user", parts: [{ text: composedPrompt }] }],
              turnComplete: true
            });
          } catch (sendErr: any) {
            this.deps.logError(`WA_WORKER send failed: ${sendErr?.message || sendErr}`);
            this.resetSession();
            finish(false);
          }
        });

        if (ok) {
          const captured = this.currentTurnOutputText.replace(/\s+/g, " ").trim();
          if (this.goAwayPending) {
            this.resetSession();
          }
          return captured;
        }
      }
      return "";
    } finally {
      this.currentPromptText = "";
      this.currentTurnOutputText = "";
    }
  }
}
