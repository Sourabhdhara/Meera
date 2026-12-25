import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFile } from "child_process";
import { GoogleGenAI, Modality, LiveServerMessage } from "@google/genai";
import { keyMultiplexer } from "../key_vault";
import { logError } from "../utils/logger";

export const WA_VOICE_SERVER_TMP = path.join(os.tmpdir(), "meera-wa-voice");

export const pcmToWavBuffer = (pcmBuf: Buffer, sampleRate = 24000, numChannels = 1, bitsPerSample = 16): Buffer => {
  if (pcmBuf.length >= 4 && pcmBuf.subarray(0, 4).toString("ascii") === "RIFF") {
    return pcmBuf;
  }
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcmBuf.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcmBuf.length, 40);
  return Buffer.concat([header, pcmBuf]);
};

export const waVoiceTranscriptCache = new Map<string, { transcript: string; timestampLocal?: string }>();

export const cacheWaVoiceTranscript = (msgId: string | undefined, transcript: string, timestampLocal?: string) => {
  const key = String(msgId || "").trim();
  if (!key || !transcript) return;
  waVoiceTranscriptCache.set(key, { transcript, timestampLocal });
  while (waVoiceTranscriptCache.size > 200) {
    const oldest = waVoiceTranscriptCache.keys().next().value;
    if (!oldest) break;
    waVoiceTranscriptCache.delete(oldest);
  }
};

const resolveFfmpegBinaryPath = (): string => {
  const candidates = [
    path.join(process.env.MEERA_APP_ROOT || process.cwd(), "node_modules", "ffmpeg-static", process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg"),
    path.join(process.cwd(), "node_modules", "ffmpeg-static", process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg")
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "ffmpeg";
};

const convertAudioFileToPcm16k = async (inputPath: string): Promise<Buffer | null> => {
  const outRaw = path.join(WA_VOICE_SERVER_TMP, `wa_stt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.pcm`);
  try {
    await fs.promises.mkdir(WA_VOICE_SERVER_TMP, { recursive: true });
    await new Promise<void>((resolve, reject) => {
      execFile(
        resolveFfmpegBinaryPath(),
        ["-y", "-i", inputPath, "-ar", "16000", "-ac", "1", "-f", "s16le", outRaw],
        { windowsHide: true, timeout: 15000 },
        (err) => (err ? reject(err) : resolve())
      );
    });
    return await fs.promises.readFile(outRaw);
  } catch (err: any) {
    console.warn("[WhatsApp Voice STT] ffmpeg PCM conversion note:", err?.message || err);
    return null;
  } finally {
    await fs.promises.unlink(outRaw).catch(() => { });
  }
};

const transcribeViaLive = async (ai: GoogleGenAI, pcm16kBuf: Buffer): Promise<{ transcript: string | null; reason?: string }> => {
  return await new Promise<{ transcript: string | null; reason?: string }>(async (resolve) => {
    const inputTranscripts: string[] = [];
    const outputTranscripts: string[] = [];
    let settled = false;
    let lastTranscriptTimer: NodeJS.Timeout | null = null;
    let liveSess: any = null;
    const finish = (reason?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (lastTranscriptTimer) clearTimeout(lastTranscriptTimer);
      try { liveSess?.close(); } catch { }
      const primary = inputTranscripts.join(" ").replace(/\s+/g, " ").trim();
      const secondary = outputTranscripts.join(" ").replace(/\s+/g, " ").trim();
      const best = primary || secondary || null;
      resolve({ transcript: best, ...(!best && reason ? { reason } : {}) });
    };
    const bumpTranscriptIdleFlush = () => {
      if (lastTranscriptTimer) clearTimeout(lastTranscriptTimer);
      lastTranscriptTimer = setTimeout(() => finish(), 900);
    };
    let sessionReady = false;
    let closedBeforeReady = false;
    let rejectConnect: (err: Error) => void = () => { };
    const connectAbortPromise = new Promise<never>((_, reject) => {
      rejectConnect = reject;
    });
    const timer = setTimeout(() => {
      if (!sessionReady) {
        closedBeforeReady = true;
        rejectConnect(new Error("Live STT connect timeout (12000ms)"));
      }
      finish("Live STT timeout (12000ms)");
    }, 12000);
    try {
      const connectCall = ai.live.connect({
        model: "gemini-3.1-flash-live-preview",
        config: {
          responseModalities: [Modality.AUDIO],
          realtimeInputConfig: {
            automaticActivityDetection: {
              prefixPaddingMs: 100,
              silenceDurationMs: 350
            }
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          systemInstruction: "Transcribe ONLY: repeat back the exact words heard in the audio verbatim. Do not answer or comment."
        },
        callbacks: {
          onmessage: (msg: LiveServerMessage) => {
            const inTxt = (msg?.serverContent as any)?.inputTranscription?.text || (msg as any)?.inputTranscription?.text;
            if (inTxt && String(inTxt).trim()) {
              inputTranscripts.push(String(inTxt).trim());
              bumpTranscriptIdleFlush();
            }
            const outTxt = (msg?.serverContent as any)?.outputTranscription?.text || (msg?.serverContent as any)?.modelTurn?.parts?.[0]?.text;
            if (outTxt && String(outTxt).trim()) {
              outputTranscripts.push(String(outTxt).trim());
              bumpTranscriptIdleFlush();
            }
            if (msg?.serverContent?.turnComplete || msg?.serverContent?.generationComplete) {
              if (inputTranscripts.length > 0 || outputTranscripts.length > 0) {
                setTimeout(() => finish(), 200);
              }
            }
          },
          onclose: (ev: any) => {
            const msg = `Live closed (${ev?.code || ""}: ${ev?.reason || ""})`;
            if (!sessionReady && !closedBeforeReady) {
              closedBeforeReady = true;
              rejectConnect(new Error(msg));
            }
            finish(msg);
          },
          onerror: (err: any) => {
            const msg = `Live error: ${err?.message || err}`;
            if (!sessionReady && !closedBeforeReady) {
              closedBeforeReady = true;
              rejectConnect(new Error(msg));
            }
            finish(msg);
          }
        }
      });
      connectCall.then((lateSess: any) => {
        if (closedBeforeReady || settled) {
          try { lateSess.close(); } catch { }
        }
      }).catch(() => { });
      liveSess = await Promise.race([connectCall, connectAbortPromise]);
      sessionReady = true;

      if (settled) return;
      const CHUNK = 6400; // 200ms @ 16kHz 16-bit mono
      for (let i = 0; i < pcm16kBuf.length; i += CHUNK) {
        liveSess.sendRealtimeInput({
          audio: { data: pcm16kBuf.subarray(i, i + CHUNK).toString("base64"), mimeType: "audio/pcm;rate=16000" }
        });
      }
      const silenceChunk = Buffer.alloc(6400).toString("base64");
      for (let s = 0; s < 4; s++) {
        liveSess.sendRealtimeInput({
          audio: { data: silenceChunk, mimeType: "audio/pcm;rate=16000" }
        });
      }
    } catch (connErr: any) {
      finish(`Live error/connect: ${connErr?.message || connErr}`);
    }
  });
};

export const transcribeAudioFileWithGemini = async (
  ai: GoogleGenAI,
  audioPath: string,
  mimeType = "audio/ogg",
  getPoolKeys: () => string[] = () => []
): Promise<string | null> => {
  const cleanMime = String(mimeType || "audio/ogg").split(";")[0].trim().toLowerCase() || "audio/ogg";
  try {
    const audioBuf = await fs.promises.readFile(audioPath);
    if (!audioBuf || audioBuf.length === 0) {
      logError(`WA_VOICE_STT empty audio file: ${audioPath}`);
      return null;
    }
    const pcm16k = await convertAudioFileToPcm16k(audioPath);
    if (!pcm16k || pcm16k.length === 0) {
      logError(`WA_VOICE_STT failed to decode audio (${cleanMime}, ${audioBuf.length} bytes) via ffmpeg.`);
      return null;
    }
    const allPoolKeys = getPoolKeys();
    const pinnedVoice = keyMultiplexer.getPinnedKey("brain1:voice");
    const nonVoiceKeys = allPoolKeys.filter((k) => Boolean(k) && k !== pinnedVoice);
    const orderedCandidates = nonVoiceKeys.length > 0
      ? [...keyMultiplexer.rankCandidates(nonVoiceKeys, "gemini-3.1-flash-live-preview", "meera:wa_stt", true), ...(pinnedVoice ? [pinnedVoice] : [])]
      : allPoolKeys;
    const tryKeys = orderedCandidates.length > 0 ? orderedCandidates : [""];
    let lastReason = "empty transcript";
    for (const candidateKey of tryKeys) {
      const release = candidateKey ? keyMultiplexer.acquireSpecificLease("meera:wa_stt", candidateKey) : () => { };
      try {
        const sttAi = candidateKey ? new GoogleGenAI({ apiKey: candidateKey }) : ai;
        const { transcript, reason } = await transcribeViaLive(sttAi, pcm16k);
        if (transcript) {
          if (candidateKey) keyMultiplexer.reportSuccess(candidateKey);
          return transcript;
        }
        lastReason = reason || lastReason;
        if (candidateKey && reason) keyMultiplexer.reportError(candidateKey, "gemini-3.1-flash-live-preview", reason);
        const retryable = /quota|rate.?limit|429|resource_exhausted|1011|closed|timeout/i.test(String(reason || ""));
        if (!retryable) break;
      } finally {
        release();
      }
    }
    logError(`WA_VOICE_STT failed (bytes=${audioBuf.length}, pcm=${pcm16k.length}, mime=${cleanMime}): ${lastReason}`);
    return null;
  } catch (err: any) {
    logError(`WA_VOICE_STT fatal: ${err?.message || err}`);
    return null;
  } finally {
    await fs.promises.unlink(audioPath).catch(() => { });
  }
};

const synthesizeViaLiveFallback = async (
  ai: GoogleGenAI,
  spokenText: string,
  voiceName: string
): Promise<{ buf: Buffer; sampleRate: number }> => {
  return await new Promise(async (resolve, reject) => {
    const chunks: Buffer[] = [];
    let sampleRate = 24000;
    let settled = false;
    let liveSess: any = null;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { liveSess?.close(); } catch { }
      if (err) reject(err);
      else if (chunks.length === 0) reject(new Error("Live TTS returned zero audio chunks."));
      else resolve({ buf: Buffer.concat(chunks), sampleRate });
    };
    let sessionReady = false;
    let closedBeforeReady = false;
    let rejectConnect: (err: Error) => void = () => { };
    const connectAbortPromise = new Promise<never>((_, reject) => {
      rejectConnect = reject;
    });
    const timer = setTimeout(() => {
      if (!sessionReady) {
        closedBeforeReady = true;
        rejectConnect(new Error("Live TTS connect timed out (60s)."));
      }
      finish(new Error("Live TTS synthesis timed out (60s)."));
    }, 60000);
    try {
      const connectCall = ai.live.connect({
        model: "gemini-3.1-flash-live-preview",
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName } },
            languageCode: "hi-IN"
          },
          systemInstruction: "Speak ONLY the user's exact provided message text aloud naturally as Meera (warm Indian Hindi/Hinglish voice). Do NOT reply to it or add any extra words."
        },
        callbacks: {
          onmessage: (msg: LiveServerMessage) => {
            const parts = msg?.serverContent?.modelTurn?.parts || [];
            for (const p of parts) {
              if (p.inlineData?.data) {
                const rateMatch = String(p.inlineData.mimeType || "").match(/rate=(\d+)/i);
                if (rateMatch) sampleRate = Number(rateMatch[1]) || 24000;
                chunks.push(Buffer.from(p.inlineData.data, "base64"));
              }
            }
            if (msg?.serverContent?.turnComplete) {
              finish();
            }
          },
          onclose: (ev: any) => {
            const err = new Error(`Live TTS closed (${ev?.code || ""}: ${ev?.reason || ""})`);
            if (!sessionReady && !closedBeforeReady) {
              closedBeforeReady = true;
              rejectConnect(err);
            }
            if (!settled) finish(chunks.length > 0 ? undefined : err);
          },
          onerror: (err: any) => {
            const e = err instanceof Error ? err : new Error(String(err?.message || err));
            if (!sessionReady && !closedBeforeReady) {
              closedBeforeReady = true;
              rejectConnect(e);
            }
            if (!settled) finish(e);
          }
        }
      });
      connectCall.then((lateSess: any) => {
        if (closedBeforeReady || settled) {
          try { lateSess.close(); } catch { }
        }
      }).catch(() => { });
      liveSess = await Promise.race([connectCall, connectAbortPromise]);
      sessionReady = true;
      if (settled) return;
      liveSess.sendClientContent({
        turns: [{ role: "user", parts: [{ text: spokenText }] }],
        turnComplete: true
      });
    } catch (connErr: any) {
      finish(connErr instanceof Error ? connErr : new Error(String(connErr?.message || connErr)));
    }
  });
};

export const synthesizeMeeraVoiceToTempWav = async (
  ai: GoogleGenAI,
  spokenText: string,
  voiceName = "Despina",
  getPoolKeys: () => string[] = () => []
): Promise<string> => {
  const cleanText = String(spokenText || "").trim();
  if (!cleanText) throw new Error("Voice note 'text' cannot be empty.");

  const allPoolKeys = getPoolKeys();
  const pinnedVoice = keyMultiplexer.getPinnedKey("brain1:voice");
  const nonVoiceKeys = allPoolKeys.filter((k) => Boolean(k) && k !== pinnedVoice);
  const orderedCandidates = nonVoiceKeys.length > 0
    ? [...keyMultiplexer.rankCandidates(nonVoiceKeys, "gemini-3.1-flash-live-preview", "meera:wa_tts", true), ...(pinnedVoice ? [pinnedVoice] : [])]
    : allPoolKeys;
  const tryKeys = orderedCandidates.length > 0 ? orderedCandidates : [""];
  let audioRes: { buf: Buffer; sampleRate: number } | null = null;
  let lastErr: any = null;
  for (const candidateKey of tryKeys) {
    const release = candidateKey ? keyMultiplexer.acquireSpecificLease("meera:wa_tts", candidateKey) : () => { };
    try {
      const ttsAi = candidateKey ? new GoogleGenAI({ apiKey: candidateKey }) : ai;
      audioRes = await synthesizeViaLiveFallback(ttsAi, cleanText, voiceName);
      if (candidateKey) keyMultiplexer.reportSuccess(candidateKey);
      break;
    } catch (err: any) {
      lastErr = err;
      if (candidateKey) keyMultiplexer.reportError(candidateKey, "gemini-3.1-flash-live-preview", err);
      const retryable = /quota|rate.?limit|429|resource_exhausted|api_key_invalid|permission_denied|\b401\b|\b403\b|1011|closed|timeout/i.test(String(err?.message || err));
      if (!retryable) throw err;
    } finally {
      release();
    }
  }
  if (!audioRes) throw lastErr || new Error("Live TTS synthesis failed on all available keys.");
  const { buf: audioBuf, sampleRate } = audioRes;

  await fs.promises.mkdir(WA_VOICE_SERVER_TMP, { recursive: true });
  const wavPath = path.join(WA_VOICE_SERVER_TMP, `wa_tts_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.wav`);
  await fs.promises.writeFile(wavPath, pcmToWavBuffer(audioBuf, sampleRate, 1, 16));
  return wavPath;
};
