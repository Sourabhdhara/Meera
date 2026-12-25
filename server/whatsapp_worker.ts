import { GoogleGenAI, Modality, LiveServerMessage } from "@google/genai";
import { keyMultiplexer } from "./key_vault";
import { callExtLlmGeminiCompat, callQwenNvidiaFallbackCompat, isBenLlmConfigured, isExtLlmConfigured } from "./ext_llm";

export interface WhatsAppWorkerDeps {
  ai?: GoogleGenAI;
  getWorkerApiKey?: () => string | undefined;
  getWorkerClient?: () => { key: string; ai: GoogleGenAI } | null;
  onWorkerConnected?: (activeKey: string) => void;
  rotateWorkerKey?: (failedKey: string, errText: string, wsCode?: number) => { quotaOrAuth: boolean; rotated: boolean };
  getSystemInstruction: () => Promise<string>;
  getToolDeclarations: () => any[];
  executeToolCall: (name: string, args: any, ctx?: { prompt?: string }) => Promise<any>;
  getSpeechVoiceName: () => string;
  logTrace: (event: string, data?: Record<string, any>) => void;
  logError: (msg: string) => void;
}

const MAX_TURN_WAIT_MS = 35000;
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
  private groqHistoryByChat = new Map<string, any[]>();
  private pendingQueueDepth = 0;
  private inboundSeq = 0;
  private latestInboundSeqByChat = new Map<string, number>();
  private supersededMsgsByChat = new Map<string, string[]>();
  private lastMeeraSyncAtByChat = new Map<string, number>();
  private activeSessionKey = "";
  private lastClosedRetryReason: "" | "quota" | "transient" = "";
  private turnSawComplete = false;
  private turnEpoch = 0;
  private sessionEpoch = 0;
  private queue: Promise<any> = Promise.resolve();

  constructor(deps: WhatsAppWorkerDeps) {
    this.deps = deps;
  }

  hasActiveSession(): boolean {
    if (this.disposed) return false;
    if (isExtLlmConfigured() || isBenLlmConfigured()) return true;
    return Boolean(this.session && !this.goAwayPending);
  }

  private extractChatKey(promptText: string): string {
    const m = promptText.match(/chat_id="([^"]+)"/i) || promptText.match(/chat_id:\s*([^\s,\n)]+)/i);
    return (m?.[1] || "__team__").trim();
  }

  private extractMessageBody(promptText: string): string {
    const m = promptText.match(/\|\s*message="([\s\S]*)"$/);
    return (m?.[1] || "").trim();
  }

  private isInboundWhatsAppPrompt(promptText: string): boolean {
    return /^\[WHATSAPP_INCOMING\]/i.test(promptText.trim());
  }

  enqueue(promptText: string): Promise<string> {
    if (this.disposed || !promptText.trim()) return Promise.resolve("");
    const chatKey = this.extractChatKey(promptText);
    const isInbound = this.isInboundWhatsAppPrompt(promptText);
    const enqueuedAt = Date.now();
    const seq = isInbound ? ++this.inboundSeq : 0;
    if (isInbound && chatKey !== "__team__") {
      this.latestInboundSeqByChat.set(chatKey, seq);
      if (this.latestInboundSeqByChat.size > 50) {
        const oldestKey = this.latestInboundSeqByChat.keys().next().value;
        if (oldestKey) this.latestInboundSeqByChat.delete(oldestKey);
      }
    }
    this.pendingQueueDepth++;
    if (this.pendingQueueDepth > 1) {
      this.deps.logTrace("WA_WORKER_QUEUED", {
        chat_id: chatKey,
        depth: this.pendingQueueDepth
      });
    }
    const run = this.queue
      .then(() => this.runTurn(promptText, { chatKey, isInbound, enqueuedAt, seq }))
      .catch((err: any) => {
        this.deps.logError(`WA_WORKER queue error: ${err?.message || err}`);
        return "";
      })
      .finally(() => {
        this.pendingQueueDepth = Math.max(0, this.pendingQueueDepth - 1);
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
    if (this.disposed || !clean) {
      return Promise.resolve();
    }
    if (/Meera already replied in chat_id=/i.test(clean)) {
      const syncChat = this.extractChatKey(clean);
      if (syncChat && syncChat !== "__team__") {
        this.lastMeeraSyncAtByChat.set(syncChat, Date.now());
        if (this.lastMeeraSyncAtByChat.size > 50) {
          const oldestKey = this.lastMeeraSyncAtByChat.keys().next().value;
          if (oldestKey) this.lastMeeraSyncAtByChat.delete(oldestKey);
        }
      }
    }
    this.pendingSyncNotes.push(clean);
    if (this.pendingSyncNotes.length > 10) this.pendingSyncNotes.shift();
    this.deps.logTrace("WA_WORKER_CONTEXT_SYNCED", { preview: clean.slice(0, 120) });
    return Promise.resolve();
  }

  resetSession(): void {
    this.sessionEpoch++;
    this.turnEpoch++;
    const old = this.session;
    this.session = null;
    this.activeSessionKey = "";
    this.goAwayPending = false;
    this.activeToolCount = 0;
    this.turnSawComplete = false;
    if (this.activeTurnPostToolTimer) {
      clearTimeout(this.activeTurnPostToolTimer);
      this.activeTurnPostToolTimer = null;
    }
    keyMultiplexer.releaseHold("brain2:qwen");
    if (old) {
      try { old.close(); } catch { }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.pendingSyncNotes = [];
    this.groqHistoryByChat.clear();
    this.latestInboundSeqByChat.clear();
    this.supersededMsgsByChat.clear();
    this.lastMeeraSyncAtByChat.clear();
    this.pendingQueueDepth = 0;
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
      const connectEpoch = this.sessionEpoch;
      let active = this.deps.getWorkerClient?.()
        || (this.deps.ai ? { key: this.deps.getWorkerApiKey?.() || "", ai: this.deps.ai } : null);
      if ((!active?.ai || (active.key && keyMultiplexer.isInCooldown(active.key, "gemini-3.1-flash-live-preview"))) && this.deps.rotateWorkerKey) {
        this.deps.rotateWorkerKey(active?.key || "", "pre-connect cooldown");
        active = this.deps.getWorkerClient?.() || null;
      }
      if (!active?.ai) {
        throw new Error("No healthy non-Voice Gemini key available for Qwen.");
      }

      const systemInstruction = await this.deps.getSystemInstruction();
      const tools = this.deps.getToolDeclarations();
      const voiceName = this.deps.getSpeechVoiceName() || "Despina";
      const sessionKey = active.key;
      let receivedAnyPacket = false;
      let closedBeforeReady = false;
      let sessionReady = false;
      let rejectConnect: (err: Error) => void = () => { };
      const connectAbortPromise = new Promise<never>((_, reject) => {
        rejectConnect = reject;
      });
      const connectTimer = setTimeout(() => {
        if (!sessionReady) {
          closedBeforeReady = true;
          rejectConnect(new Error("WA_WORKER live.connect timeout (12s) before setupComplete."));
        }
      }, 12000);
      let sess: any = null;
      const connectCall = active.ai.live.connect({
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
            if (!receivedAnyPacket) {
              receivedAnyPacket = true;
              if (sessionKey) {
                keyMultiplexer.reportSuccess(sessionKey);
                this.deps.onWorkerConnected?.(sessionKey);
              }
            }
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
              const callTurnEpoch = this.turnEpoch;
              this.turnToolCallsCount += calls.length;
              if (this.activeTurnPostToolTimer) {
                clearTimeout(this.activeTurnPostToolTimer);
                this.activeTurnPostToolTimer = null;
              }
              if (message.serverContent?.turnComplete) {
                this.turnSawComplete = true;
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
                  if (callTurnEpoch === this.turnEpoch) {
                    this.activeToolCount = Math.max(0, this.activeToolCount - 1);
                  }
                }
              }
              if (callTurnEpoch !== this.turnEpoch) return;
              try {
                if (this.session) {
                  this.session.sendToolResponse({ functionResponses: responses });
                }
              } catch (sendErr: any) {
                this.deps.logError(`WA_WORKER toolResponse send failed: ${sendErr?.message || sendErr}`);
              }
              if (
                (performedTerminalAction || this.turnSawComplete) &&
                this.activeToolCount === 0 &&
                this.activeTurnFinish
              ) {
                if (this.activeTurnPostToolTimer) clearTimeout(this.activeTurnPostToolTimer);
                this.activeTurnPostToolTimer = setTimeout(() => {
                  if (callTurnEpoch === this.turnEpoch && this.activeToolCount === 0 && this.activeTurnFinish) {
                    const done = this.activeTurnFinish;
                    this.activeTurnFinish = null;
                    done();
                  }
                }, POST_ACTION_GRACE_MS);
              }
            }

            if (message.serverContent?.turnComplete) {
              this.turnSawComplete = true;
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
            const closeCode = Number(ev?.code || 0);
            const closeReason = String(ev?.reason || "");
            const isQuotaOrAuth =
              closeCode === 1011 ||
              /quota|rate.?limit|429|resource_exhausted|api_key_invalid|permission_denied|\b401\b|\b403\b/i.test(closeReason);
            const isCurrentSession = !this.session || this.session === sess;
            if (this.session === sess) {
              this.session = null;
              this.activeSessionKey = "";
              keyMultiplexer.releaseHold("brain2:qwen");
            }
            this.deps.logTrace("WA_WORKER_CLOSED", { code: ev?.code, reason: closeReason });
            let rotated = false;
            if (isQuotaOrAuth && this.deps.rotateWorkerKey) {
              rotated = Boolean(this.deps.rotateWorkerKey(sessionKey, closeReason, closeCode)?.rotated);
            }
            // @google/genai's live.connect() awaits setupCompletePromise forever if WS closes before setupComplete.
            // Reject connectAbortPromise immediately so ensureSession()/queue never deadlock.
            if (!sessionReady) {
              if (closedBeforeReady) return;
              closedBeforeReady = true;
              clearTimeout(connectTimer);
              const err = new Error(
                `WA_WORKER closed before setupComplete (code=${closeCode || 0}, reason=${closeReason || "unknown"})`
              ) as Error & { rotationHandled?: boolean; quotaOrAuth?: boolean; rotated?: boolean };
              err.rotationHandled = isQuotaOrAuth;
              err.quotaOrAuth = isQuotaOrAuth;
              err.rotated = rotated;
              rejectConnect(err);
              return;
            }
            if (this.activeTurnFinish && isCurrentSession) {
              const noProgressYet = this.turnToolCallsCount === 0 && !this.currentTurnOutputText.trim();
              this.lastClosedRetryReason = noProgressYet
                ? (isQuotaOrAuth && rotated ? "quota" : !isQuotaOrAuth ? "transient" : "")
                : "";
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
      connectCall.then((lateSess: any) => {
        if (closedBeforeReady || this.disposed) {
          try { lateSess.close(); } catch { }
        }
      }).catch(() => { });

      try {
        sess = await Promise.race([connectCall, connectAbortPromise]);
      } finally {
        clearTimeout(connectTimer);
      }
      sessionReady = true;

      if (closedBeforeReady || this.disposed || connectEpoch !== this.sessionEpoch) {
        try { sess.close(); } catch { }
        throw new Error("WhatsApp worker session closed/reset before ready.");
      }

      this.session = sess;
      this.activeSessionKey = sessionKey;
      this.goAwayPending = false;
      keyMultiplexer.setPinnedHold("brain2:qwen", sessionKey || this.deps.getWorkerApiKey?.());
      this.deps.logTrace("WA_WORKER_CONNECTED", { toolCount: tools.length });
      return sess;
    })();

    try {
      return await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  private async runGroqTurn(composedPrompt: string): Promise<string | null> {
    const systemInstruction = await this.deps.getSystemInstruction();
    const tools = this.deps.getToolDeclarations();
    const chatKey = this.extractChatKey(composedPrompt);
    const chatHistory = this.groqHistoryByChat.get(chatKey) || [];
    const turnContents: any[] = [
      ...chatHistory.slice(-4),
      { role: "user", parts: [{ text: composedPrompt }] }
    ];
    let finalText = "";
    let sawModelOutput = false;
    let totalToolCalls = 0;

    for (let round = 0; round < 3; round++) {
      if (this.disposed) return finalText;
      let lastGroqErr = "";
      let out = isExtLlmConfigured()
        ? await callExtLlmGeminiCompat({
            contents: turnContents,
            systemInstruction,
            tools,
            timeoutMs: 20000,
            onError: (msg) => { lastGroqErr = msg; }
          })
        : null;
      if (!out?.res && isBenLlmConfigured()) {
        if (lastGroqErr) {
          this.deps.logTrace("WA_WORKER_GROQ_TO_NVIDIA", { reason: lastGroqErr.slice(0, 140) });
        }
        let lastNvErr = "";
        out = await callQwenNvidiaFallbackCompat({
          contents: turnContents,
          systemInstruction,
          tools,
          timeoutMs: 20000,
          onError: (msg) => { lastNvErr = msg; }
        });
        if (!out?.res && lastNvErr) {
          lastGroqErr = `${lastGroqErr ? lastGroqErr + " || " : ""}nvidia: ${lastNvErr}`;
        }
      }
      if (!out?.res) {
        if (lastGroqErr) this.deps.logError(`WA_WORKER Groq/NVIDIA failed: ${lastGroqErr}`);
        return sawModelOutput ? finalText : null;
      }
      sawModelOutput = true;

      const candParts = out.res.candidates?.[0]?.content?.parts || [];
      if (out.res.text && typeof out.res.text === "string" && out.res.text.trim()) {
        finalText = out.res.text.trim();
      }
      const calls = Array.isArray(out.res.functionCalls) ? out.res.functionCalls : [];
      if (round === 0) {
        this.deps.logTrace("WA_WORKER_GROQ_TURN", { model: out.modelUsed, toolCount: tools.length, calls: calls.length });
      }
      if (calls.length === 0) break;

      totalToolCalls += calls.length;
      turnContents.push({ role: "model", parts: candParts });
      const respParts: any[] = [];
      let performedTerminalAction = false;
      for (const fc of calls) {
        const toolName = String(fc.name || "");
        try {
          const result = await this.deps.executeToolCall(toolName, fc.args || {}, { prompt: composedPrompt });
          respParts.push({ functionResponse: { name: toolName, response: result } });
          if (
            toolName === "stay_silent" ||
            toolName === "ask_user_about_whatsapp" ||
            (toolName.startsWith("mcp_whatsapp_whatsapp_send_") && !result?.isError) ||
            toolName === "mcp_whatsapp_whatsapp_react_message"
          ) {
            performedTerminalAction = true;
          }
        } catch (err: any) {
          respParts.push({ functionResponse: { name: toolName, response: { ok: false, error: err?.message || String(err) } } });
        }
      }
      turnContents.push({ role: "user", parts: respParts });
      if (performedTerminalAction) break;
    }

    if (totalToolCalls === 0) {
      this.deps.logTrace("WA_WORKER_NO_TOOL", { provider: "groq", promptPreview: composedPrompt.slice(0, 80) });
    }
    const updatedHistory = [
      ...chatHistory,
      { role: "user", parts: [{ text: composedPrompt.slice(0, 700) }] },
      ...(finalText ? [{ role: "model", parts: [{ text: finalText.slice(0, 400) }] }] : [])
    ].slice(-6);
    this.groqHistoryByChat.delete(chatKey);
    this.groqHistoryByChat.set(chatKey, updatedHistory);
    if (this.groqHistoryByChat.size > 25) {
      const oldestKey = this.groqHistoryByChat.keys().next().value;
      if (oldestKey) this.groqHistoryByChat.delete(oldestKey);
    }
    return finalText;
  }

  private async runTurn(
    promptText: string,
    meta?: { chatKey: string; isInbound: boolean; enqueuedAt: number; seq: number }
  ): Promise<string> {
    if (this.disposed) return "";
    const nowMs = Date.now();
    const chatKey = meta?.chatKey || this.extractChatKey(promptText);
    const isInbound = meta?.isInbound ?? this.isInboundWhatsAppPrompt(promptText);
    const queueDelayMs = meta?.enqueuedAt ? Math.max(0, nowMs - meta.enqueuedAt) : 0;

    if (isInbound && chatKey !== "__team__") {
      const meeraRepliedAt = this.lastMeeraSyncAtByChat.get(chatKey) || 0;
      if (meta?.enqueuedAt && meeraRepliedAt > meta.enqueuedAt) {
        this.supersededMsgsByChat.delete(chatKey);
        this.deps.logTrace("WA_WORKER_SKIPPED_STALE", {
          chat_id: chatKey,
          reason: "meera_already_replied",
          delayMs: queueDelayMs
        });
        return "";
      }
      const latestSeq = this.latestInboundSeqByChat.get(chatKey) || 0;
      if (meta?.seq && latestSeq > meta.seq) {
        const skippedBody = this.extractMessageBody(promptText);
        if (skippedBody) {
          const prev = this.supersededMsgsByChat.get(chatKey) || [];
          prev.push(skippedBody.slice(0, 180));
          if (prev.length > 5) prev.shift();
          this.supersededMsgsByChat.set(chatKey, prev);
        }
        this.deps.logTrace("WA_WORKER_COALESCED", {
          chat_id: chatKey,
          seq: meta.seq,
          latestSeq,
          delayMs: queueDelayMs
        });
        return "";
      }
    }

    const earlierMsgs = (isInbound && chatKey !== "__team__")
      ? (this.supersededMsgsByChat.get(chatKey) || [])
      : [];
    if (earlierMsgs.length > 0) this.supersededMsgsByChat.delete(chatKey);

    const drainedNotes = this.pendingSyncNotes.splice(0);
    const extraNotices: string[] = [];
    if (earlierMsgs.length > 0) {
      extraNotices.push(`[EARLIER MESSAGES FROM THIS SAME CHAT (answer together in ONE fresh reply, don't double-reply): ${earlierMsgs.map((m) => `"${m}"`).join(" -> ")}]`);
    }
    if (isInbound && queueDelayMs >= 15000) {
      extraNotices.push(`[QUEUE_DELAY=${Math.round(queueDelayMs / 1000)}s: Call mcp_whatsapp_whatsapp_get_chat_messages(chat_id="${chatKey}", limit=8) BEFORE replying so you don't send an outdated answer!]`);
    }
    const prefixBlocks = [
      ...(drainedNotes.length > 0 ? [`[RECENT MEERA SYNC UPDATES:\n${drainedNotes.join("\n")}\n]`] : []),
      ...extraNotices
    ];
    const composedPrompt = prefixBlocks.length > 0
      ? `${prefixBlocks.join("\n")}\n\n${promptText}`
      : promptText;
    this.currentPromptText = composedPrompt;
    this.currentTurnOutputText = "";
    // Brain 2 (Qwen) primary route: Groq -> NVIDIA NIM text (qwen4-35b-a3b) -> single Gemini key!
    if (isExtLlmConfigured() || isBenLlmConfigured()) {
      try {
        const fastReply = await this.runGroqTurn(composedPrompt);
        if (fastReply !== null) return fastReply;
        this.deps.logError("WA_WORKER Groq+NVIDIA returned null — falling back to single Gemini key.");
      } catch (gErr: any) {
        this.deps.logError(`WA_WORKER Groq+NVIDIA error: ${gErr?.message || gErr}`);
      }
    }
    try {
      const maxAttempts = 12;
      let transientRetries = 0;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        this.lastClosedRetryReason = "";
        let sess: any;
        try {
          sess = await this.ensureSession();
        } catch (connErr: any) {
          const msg = String(connErr?.message || connErr);
          this.deps.logError(`WA_WORKER connect attempt ${attempt + 1} failed: ${msg}`);
          const activeKey = this.activeSessionKey || this.deps.getWorkerApiKey?.() || "";
          this.resetSession();
          if (connErr?.rotationHandled) {
            if (connErr.rotated) continue;
            return "";
          }
          const isQuotaOrAuth = /quota|rate.?limit|429|resource_exhausted|api_key_invalid|permission_denied|\b401\b|\b403\b|1011/i.test(msg);
          if (isQuotaOrAuth && this.deps.rotateWorkerKey) {
            const rot = this.deps.rotateWorkerKey(activeKey, msg);
            if (rot.rotated) continue;
          }
          if (!isQuotaOrAuth && attempt === 0 && !/no healthy non-voice/i.test(msg)) continue;
          return "";
        }

        this.currentTurnOutputText = "";
        this.turnEpoch++;
        this.activeToolCount = 0;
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
          const onDone = () => finish(!this.lastClosedRetryReason);
          const turnTimeout = setTimeout(() => {
            this.turnEpoch++;
            this.activeToolCount = 0;
            this.deps.logTrace("WA_WORKER_TURN_TIMEOUT", { promptPreview: promptText.slice(0, 80) });
            finish(true);
          }, MAX_TURN_WAIT_MS);
          this.activeTurnFinish = onDone;

          try {
            this.turnToolCallsCount = 0;
            this.turnSawComplete = false;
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
        const closeReason = this.lastClosedRetryReason as ("" | "quota" | "transient");
        if (closeReason === "quota") continue;
        if (closeReason === "transient" && transientRetries < 1) {
          transientRetries++;
          continue;
        }
        if (!closeReason && attempt >= 1) return "";
      }
      return "";
    } finally {
      this.currentPromptText = "";
      this.currentTurnOutputText = "";
    }
  }
}
