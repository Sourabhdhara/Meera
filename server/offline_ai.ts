/**
 * MEERA 100% Offline AI Fallback Engine
 * - LLM: Local Ollama (http://127.0.0.1:11434) with native desktop + FTS5 RAG tool execution
 * - STT: Persistent offline Whisper worker (faster-whisper / whisper) with built-in
 *        Windows System.Speech.Recognition (MS-1033) zero-install fallback
 * - TTS: Windows System.Speech.Synthesis WAV -> 24kHz Int16 PCM streamed cleanly over WS
 */
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { DATA_DIR } from "./server_paths";
import { redactSecrets } from "./safety";

const OLLAMA_BASE_URL = process.env.MEERA_OLLAMA_URL || "http://127.0.0.1:11434";

export interface OfflineAiSettings {
  offlineMode: "auto" | "force" | "off";
  ollamaModel: string;
  whisperModel: string;
}

let cachedOfflineSettings: OfflineAiSettings = {
  offlineMode: "auto",
  ollamaModel: "",
  whisperModel: "base"
};

let ollamaServeAttempted = false;
let activePullState: { running: boolean; model: string; status: string; error?: string } = {
  running: false,
  model: "",
  status: ""
};
let activeWhisperInstallState: { running: boolean; status: string; error?: string } = {
  running: false,
  status: ""
};

export function setCachedOfflineSettings(patch: Partial<OfflineAiSettings>): void {
  const mode = patch.offlineMode === "force" || patch.offlineMode === "off" || patch.offlineMode === "auto"
    ? patch.offlineMode
    : cachedOfflineSettings.offlineMode;
  cachedOfflineSettings = {
    offlineMode: mode,
    ollamaModel: typeof patch.ollamaModel === "string" ? patch.ollamaModel.trim() : cachedOfflineSettings.ollamaModel,
    whisperModel: typeof patch.whisperModel === "string" && patch.whisperModel.trim()
      ? patch.whisperModel.trim()
      : cachedOfflineSettings.whisperModel
  };
}

export function getCachedOfflineSettings(): OfflineAiSettings {
  return { ...cachedOfflineSettings };
}

function findOllamaBinary(): string | null {
  const candidates = [
    path.join(os.homedir(), "AppData", "Local", "Programs", "Ollama", "ollama.exe"),
    "ollama"
  ];
  for (const c of candidates) {
    if (c === "ollama" || fs.existsSync(c)) return c;
  }
  return null;
}

async function pingOllamaTags(timeoutMs = 1500): Promise<{ running: boolean; models: string[] }> {
  try {
    const res = await fetch(`${OLLAMA_BASE_URL}/api/tags`, {
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return { running: false, models: [] };
    const data: any = await res.json();
    const models: string[] = Array.isArray(data?.models)
      ? data.models.map((m: any) => String(m?.name || m?.model || "").trim()).filter(Boolean)
      : [];
    return { running: true, models };
  } catch {
    return { running: false, models: [] };
  }
}

export async function ensureOllamaRunning(): Promise<{ installed: boolean; running: boolean; models: string[]; activeModel: string }> {
  const bin = findOllamaBinary();
  let ping = await pingOllamaTags(1400);
  if (!ping.running && bin && !ollamaServeAttempted) {
    ollamaServeAttempted = true;
    try {
      const child = spawn(bin, ["serve"], {
        detached: true,
        windowsHide: true,
        stdio: "ignore"
      });
      child.unref();
      await new Promise((r) => setTimeout(r, 1500));
      ping = await pingOllamaTags(1500);
    } catch { }
  }
  const activeModel =
    (cachedOfflineSettings.ollamaModel && ping.models.includes(cachedOfflineSettings.ollamaModel)
      ? cachedOfflineSettings.ollamaModel
      : "") ||
    ping.models.find((m) => /qwen|llama|gemma|phi|mistral|deepseek/i.test(m)) ||
    ping.models[0] ||
    cachedOfflineSettings.ollamaModel ||
    "";
  return {
    installed: Boolean(bin),
    running: ping.running,
    models: ping.models,
    activeModel
  };
}

function resolveOfflineAudioWorkerPath(): string | null {
  const candidates = [
    path.join(process.env.MEERA_APP_ROOT || process.cwd(), "dist", "offline_audio_worker.py"),
    path.join(__dirname, "offline_audio_worker.py"),
    path.join(process.cwd(), "dist", "offline_audio_worker.py"),
    path.join(process.cwd(), "server", "offline_audio_worker.py")
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

export async function checkWhisperBackend(): Promise<{ backend: "faster_whisper" | "openai_whisper" | "none" }> {
  const workerPath = resolveOfflineAudioWorkerPath();
  if (!workerPath) return { backend: "none" };
  return new Promise((resolve) => {
    const child = spawn("python", [workerPath, "--check"], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    const timer = setTimeout(() => { try { child.kill(); } catch { } resolve({ backend: "none" }); }, 3500);
    child.stdout?.on("data", (d) => { out += d.toString(); });
    child.on("close", () => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out.trim() || "{}");
        if (j.backend === "faster_whisper" || j.backend === "openai_whisper") {
          return resolve({ backend: j.backend });
        }
      } catch { }
      resolve({ backend: "none" });
    });
    child.on("error", () => { clearTimeout(timer); resolve({ backend: "none" }); });
  });
}

export async function getOfflineStackStatus(): Promise<{
  settings: OfflineAiSettings;
  ollama: { installed: boolean; running: boolean; models: string[]; activeModel: string; pullState: typeof activePullState };
  stt: { whisperBackend: "faster_whisper" | "openai_whisper" | "none"; fallbackEngine: string; installState: typeof activeWhisperInstallState };
  tts: { engine: string; voice: string };
}> {
  const [ollama, stt] = await Promise.all([ensureOllamaRunning(), checkWhisperBackend()]);
  return {
    settings: getCachedOfflineSettings(),
    ollama: { ...ollama, pullState: { ...activePullState } },
    stt: {
      whisperBackend: stt.backend,
      fallbackEngine: stt.backend !== "none" ? stt.backend : "windows_sapi_en_us",
      installState: { ...activeWhisperInstallState }
    },
    tts: {
      engine: "windows_system_speech",
      voice: "Microsoft Zira Desktop (24kHz PCM)"
    }
  };
}

export function startOllamaModelPull(modelName: string): { started: boolean; message: string } {
  const cleanModel = String(modelName || "qwen2.5:1.5b").trim() || "qwen2.5:1.5b";
  if (activePullState.running) {
    return { started: false, message: `Already pulling ${activePullState.model} (${activePullState.status}).` };
  }
  const bin = findOllamaBinary();
  if (!bin) {
    return { started: false, message: "Ollama is not installed on this PC." };
  }
  activePullState = { running: true, model: cleanModel, status: "starting pull..." };
  void (async () => {
    await ensureOllamaRunning();
    const child = spawn(bin, ["pull", cleanModel], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const onLine = (chunk: any) => {
      const txt = String(chunk || "").replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").trim();
      if (txt) activePullState.status = txt.split(/\r?\n/).pop()?.slice(0, 120) || "downloading...";
    };
    child.stdout?.on("data", onLine);
    child.stderr?.on("data", onLine);
    child.on("close", (code) => {
      if (code === 0) {
        cachedOfflineSettings.ollamaModel = cleanModel;
        activePullState = { running: false, model: cleanModel, status: "ready" };
      } else {
        activePullState = { running: false, model: cleanModel, status: "failed", error: `ollama pull exited with ${code}` };
      }
    });
    child.on("error", (err) => {
      activePullState = { running: false, model: cleanModel, status: "failed", error: err.message };
    });
  })();
  return { started: true, message: `Started pulling Ollama model '${cleanModel}' in background.` };
}

export function startWhisperInstall(): { started: boolean; message: string } {
  if (activeWhisperInstallState.running) {
    return { started: false, message: `Whisper install already running (${activeWhisperInstallState.status}).` };
  }
  activeWhisperInstallState = { running: true, status: "pip install faster-whisper..." };
  const child = spawn("python", ["-m", "pip", "install", "--quiet", "faster-whisper"], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let errTxt = "";
  child.stderr?.on("data", (d) => { errTxt += d.toString(); });
  child.on("close", (code) => {
    if (code === 0) {
      activeWhisperInstallState = { running: false, status: "installed" };
    } else {
      activeWhisperInstallState = { running: false, status: "failed", error: errTxt.slice(-220) || `pip exited ${code}` };
    }
  });
  child.on("error", (e) => {
    activeWhisperInstallState = { running: false, status: "failed", error: e.message };
  });
  return { started: true, message: "Started installing faster-whisper via pip in background." };
}

// ---------------------------------------------------------------------------
// Persistent Whisper STT Worker + Windows System.Speech Offline Fallback
// ---------------------------------------------------------------------------
let whisperProc: ReturnType<typeof spawn> | null = null;
let whisperReady = false;
let whisperStartPromise: Promise<boolean> | null = null;
let whisperReqSeq = 0;
const pendingWhisperReqs = new Map<string, (res: { ok: boolean; text: string; language?: string; error?: string }) => void>();

function ensureWhisperWorker(): Promise<boolean> {
  if (whisperProc && !whisperProc.killed && whisperReady) return Promise.resolve(true);
  if (whisperStartPromise) return whisperStartPromise;

  const scriptPath = resolveOfflineAudioWorkerPath();
  if (!scriptPath) return Promise.resolve(false);

  whisperStartPromise = new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      whisperStartPromise = null;
      resolve(ok);
    };
    const child = spawn("python", [scriptPath], {
      windowsHide: true,
      env: { ...process.env, MEERA_WHISPER_MODEL: cachedOfflineSettings.whisperModel || "base" },
      stdio: ["pipe", "pipe", "pipe"]
    });
    whisperProc = child;
    whisperReady = false;
    let buf = "";
    const timer = setTimeout(() => finish(false), 25000);
    child.stdout?.on("data", (d) => {
      buf += d.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        try {
          const msg = JSON.parse(line);
          if (msg.ready) {
            clearTimeout(timer);
            whisperReady = true;
            finish(true);
          } else if (msg.id && pendingWhisperReqs.has(String(msg.id))) {
            const cb = pendingWhisperReqs.get(String(msg.id))!;
            pendingWhisperReqs.delete(String(msg.id));
            cb({ ok: Boolean(msg.ok), text: String(msg.text || ""), language: msg.language, error: msg.error });
          } else if (msg.ok === false && !whisperReady) {
            clearTimeout(timer);
            finish(false);
          }
        } catch { }
        nl = buf.indexOf("\n");
      }
    });
    const cleanup = () => {
      clearTimeout(timer);
      if (whisperProc === child) {
        whisperProc = null;
        whisperReady = false;
      }
      for (const [, cb] of pendingWhisperReqs) {
        try { cb({ ok: false, text: "", error: "Whisper worker closed" }); } catch { }
      }
      pendingWhisperReqs.clear();
      finish(false);
    };
    child.on("close", cleanup);
    child.on("error", cleanup);
  });
  return whisperStartPromise;
}

function buildWavFromPcm16(pcmSamples: Int16Array, sampleRate = 16000): Buffer {
  const dataBytes = pcmSamples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20);  // PCM format
  buf.writeUInt16LE(1, 22);  // Mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);  // Block align
  buf.writeUInt16LE(16, 34); // Bits per sample
  buf.write("data", 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < pcmSamples.length; i++) {
    buf.writeInt16LE(pcmSamples[i], 44 + i * 2);
  }
  return buf;
}

async function runWindowsSapiStt(wavPath: string): Promise<string> {
  const safePath = wavPath.replace(/'/g, "''");
  const ps = `
    $ErrorActionPreference = 'SilentlyContinue'
    Add-Type -AssemblyName System.Speech
    $rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine([System.Globalization.CultureInfo]::GetCultureInfo('en-US'))
    $rec.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
    $rec.SetInputToWaveFile('${safePath}')
    $texts = New-Object System.Collections.Generic.List[string]
    while ($true) {
      $r = $rec.Recognize()
      if ($null -eq $r) { break }
      if ($r.Text) { $texts.Add($r.Text) }
    }
    $rec.Dispose()
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    Write-Output ($texts -join ' ')
  `;
  return new Promise((resolve) => {
    const encoded = Buffer.from(ps, "utf16le").toString("base64");
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"]
    });
    let out = "";
    const timer = setTimeout(() => { try { child.kill(); } catch { } resolve(""); }, 8000);
    child.stdout?.on("data", (d) => { out += d.toString("utf8"); });
    child.on("close", () => { clearTimeout(timer); resolve(out.trim()); });
    child.on("error", () => { clearTimeout(timer); resolve(""); });
  });
}

export async function transcribeOfflinePcm16k(
  pcmSamples: Int16Array
): Promise<{ ok: boolean; text: string; engine: "whisper" | "windows_sapi"; error?: string }> {
  if (!pcmSamples || pcmSamples.length < 3200) {
    return { ok: false, text: "", engine: "windows_sapi", error: "Audio clip too short." };
  }
  const tmpWav = path.join(os.tmpdir(), `meera_off_stt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.wav`);
  await fs.promises.writeFile(tmpWav, buildWavFromPcm16(pcmSamples, 16000));

  try {
    const whisperOk = await ensureWhisperWorker();
    if (whisperOk && whisperProc && !whisperProc.killed && whisperProc.stdin?.writable) {
      const id = `w_${++whisperReqSeq}`;
      const res = await new Promise<{ ok: boolean; text: string; error?: string }>((resolve) => {
        const timer = setTimeout(() => {
          pendingWhisperReqs.delete(id);
          resolve({ ok: false, text: "", error: "Whisper timed out" });
        }, 20000);
        pendingWhisperReqs.set(id, (r) => { clearTimeout(timer); resolve(r); });
        try {
          whisperProc!.stdin!.write(JSON.stringify({ id, wav_path: tmpWav }) + "\n");
        } catch {
          clearTimeout(timer);
          pendingWhisperReqs.delete(id);
          resolve({ ok: false, text: "", error: "Failed writing to Whisper worker" });
        }
      });
      if (res.ok && res.text.trim()) {
        return { ok: true, text: res.text.trim(), engine: "whisper" };
      }
    }

    const sapiText = await runWindowsSapiStt(tmpWav);
    if (sapiText) {
      return { ok: true, text: sapiText, engine: "windows_sapi" };
    }
    return { ok: false, text: "", engine: whisperOk ? "whisper" : "windows_sapi", error: "No speech recognized offline." };
  } finally {
    fs.promises.unlink(tmpWav).catch(() => { });
  }
}

// ---------------------------------------------------------------------------
// Offline TTS: Windows System.Speech WAV -> 24kHz Mono Int16 PCM Base64 Chunks
// ---------------------------------------------------------------------------
function parseWavAndResampleTo24k(wavBuf: Buffer): Buffer | null {
  if (wavBuf.length < 44 || wavBuf.toString("ascii", 0, 4) !== "RIFF") return null;
  let pos = 12;
  let srcRate = 22050;
  let channels = 1;
  let bitsPerSample = 16;
  let dataStart = -1;
  let dataSize = 0;

  while (pos + 8 <= wavBuf.length) {
    const id = wavBuf.toString("ascii", pos, pos + 4);
    const sz = wavBuf.readUInt32LE(pos + 4);
    if (id === "fmt " && sz >= 16 && pos + 8 + sz <= wavBuf.length) {
      channels = wavBuf.readUInt16LE(pos + 10);
      srcRate = wavBuf.readUInt32LE(pos + 12);
      bitsPerSample = wavBuf.readUInt16LE(pos + 22);
    } else if (id === "data") {
      dataStart = pos + 8;
      dataSize = Math.min(sz, wavBuf.length - dataStart);
      break;
    }
    pos += 8 + sz + (sz % 2);
  }
  if (dataStart < 0 || dataSize <= 0 || bitsPerSample !== 16) return null;

  const frameSize = channels * 2;
  const srcFrames = Math.floor(dataSize / frameSize);
  if (srcFrames <= 0) return null;

  const mono = new Float32Array(srcFrames);
  for (let i = 0; i < srcFrames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      sum += wavBuf.readInt16LE(dataStart + i * frameSize + c * 2) / 32768.0;
    }
    mono[i] = sum / channels;
  }

  const targetRate = 24000;
  const outLen = Math.max(1, Math.round((srcFrames * targetRate) / srcRate));
  const out = Buffer.alloc(outLen * 2);
  const ratio = srcFrames / outLen;
  for (let i = 0; i < outLen; i++) {
    const srcIdx = i * ratio;
    const i0 = Math.floor(srcIdx);
    const i1 = Math.min(srcFrames - 1, i0 + 1);
    const frac = srcIdx - i0;
    const sample = mono[i0] + (mono[i1] - mono[i0]) * frac;
    const clamped = Math.max(-1, Math.min(1, sample));
    out.writeInt16LE(Math.round(clamped * 32767), i * 2);
  }
  return out;
}

export async function synthesizeOfflineTtsPcm24k(text: string): Promise<Buffer | null> {
  const cleanText = String(text || "").replace(/[\r\n*`#_]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 1200);
  if (!cleanText) return null;

  const tmpWav = path.join(os.tmpdir(), `meera_off_tts_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.wav`);
  const b64Text = Buffer.from(cleanText, "utf8").toString("base64");
  const safePath = tmpWav.replace(/'/g, "''");
  const ps = `
    $ErrorActionPreference = 'SilentlyContinue'
    Add-Type -AssemblyName System.Speech
    $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
    try { $synth.SelectVoiceByHints([System.Speech.Synthesis.VoiceGender]::Female) } catch {}
    $synth.Rate = 1
    $synth.SetOutputToWaveFile('${safePath}')
    $bytes = [System.Convert]::FromBase64String('${b64Text}')
    $txt = [System.Text.Encoding]::UTF8.GetString($bytes)
    $synth.Speak($txt)
    $synth.SetOutputToNull()
    $synth.Dispose()
  `;

  try {
    await new Promise<void>((resolve) => {
      const encoded = Buffer.from(ps, "utf16le").toString("base64");
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
        windowsHide: true,
        stdio: ["ignore", "ignore", "ignore"]
      });
      const timer = setTimeout(() => { try { child.kill(); } catch { } resolve(); }, 15000);
      child.on("close", () => { clearTimeout(timer); resolve(); });
      child.on("error", () => { clearTimeout(timer); resolve(); });
    });

    if (!fs.existsSync(tmpWav)) return null;
    const wavBuf = await fs.promises.readFile(tmpWav);
    return parseWavAndResampleTo24k(wavBuf);
  } finally {
    fs.promises.unlink(tmpWav).catch(() => { });
  }
}

// ---------------------------------------------------------------------------
// Local Ollama Chat + Tool-Calling Client
// ---------------------------------------------------------------------------
export interface OllamaChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: Array<{ function: { name: string; arguments: Record<string, any> | string } }>;
}

export async function callOllamaText(opts: {
  system?: string;
  prompt: string;
  model?: string;
  temperature?: number;
  timeoutMs?: number;
}): Promise<string | null> {
  const status = await ensureOllamaRunning();
  if (!status.running) return null;
  const model = opts.model || status.activeModel;
  if (!model) return null;

  const messages: OllamaChatMessage[] = [];
  if (opts.system?.trim()) messages.push({ role: "system", content: opts.system.trim() });
  messages.push({ role: "user", content: opts.prompt });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs || 45000);
  try {
    const res = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages,
        stream: false,
        options: { temperature: opts.temperature ?? 0.3 }
      }),
      signal: controller.signal
    });
    if (!res.ok) return null;
    const json: any = await res.json();
    const content = json?.message?.content;
    return typeof content === "string" && content.trim() ? content.trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const OFFLINE_TOOLS_OLLAMA = [
  {
    type: "function",
    function: {
      name: "get_current_time",
      description: "Returns the exact current local date and time.",
      parameters: { type: "object", properties: {} }
    }
  },
  {
    type: "function",
    function: {
      name: "system_status",
      description: "Checks CPU, RAM, battery, and disk usage of the PC.",
      parameters: { type: "object", properties: {} }
    }
  },
  {
    type: "function",
    function: {
      name: "list_open_windows",
      description: "Lists currently open Windows applications and titles.",
      parameters: { type: "object", properties: {} }
    }
  },
  {
    type: "function",
    function: {
      name: "launch_application",
      description: "Opens an app like notepad, calculator, chrome, settings, explorer.",
      parameters: {
        type: "object",
        properties: { app_name: { type: "string" } },
        required: ["app_name"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "close_window",
      description: "Closes an open window matching title_query.",
      parameters: {
        type: "object",
        properties: { title_query: { type: "string" } },
        required: ["title_query"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "set_system_volume",
      description: "Sets Windows volume percent (0-100).",
      parameters: {
        type: "object",
        properties: { level: { type: "integer" } },
        required: ["level"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "control_media_playback",
      description: "Play, pause, next, or previous media track.",
      parameters: {
        type: "object",
        properties: { action: { type: "string", enum: ["play", "pause", "play_pause", "next", "previous"] } },
        required: ["action"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description: "Finds local files/folders matching filename_query.",
      parameters: {
        type: "object",
        properties: { filename_query: { type: "string" }, search_directory: { type: "string" } },
        required: ["filename_query"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "index_local_folder",
      description: "Indexes a local folder into SQLite FTS5 for offline deep research.",
      parameters: {
        type: "object",
        properties: { folder_path: { type: "string" } }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "local_deep_research",
      description: "Searches indexed local documents (FTS5 BM25) to answer questions from PC files offline.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" }, folder_path: { type: "string" } },
        required: ["query"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "click_screen_element",
      description: "Clicks a visible UI button/link using Windows UIA + Native OCR offline.",
      parameters: {
        type: "object",
        properties: { target: { type: "string" }, action: { type: "string" } },
        required: ["target"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "move_mouse",
      description: "Moves or sweeps cursor across screen.",
      parameters: {
        type: "object",
        properties: { x: { type: "integer" }, y: { type: "integer" }, pattern: { type: "string" } }
      }
    }
  }
];

export async function runOllamaOfflineTurn(opts: {
  userText: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  systemPrompt: string;
  executeTool: (name: string, args: Record<string, any>) => Promise<any>;
}): Promise<{ ok: boolean; reply: string; model?: string; toolsUsed: string[] }> {
  const status = await ensureOllamaRunning();
  if (!status.installed) {
    return {
      ok: false,
      toolsUsed: [],
      reply: "Boss, abhi internet band hai aur is PC par Ollama install nahi mila. Ollama aur ek local model daalte hi main bina net ke baat kar paungi."
    };
  }
  if (!status.running || !status.activeModel) {
    return {
      ok: false,
      toolsUsed: [],
      reply: "Boss, internet band hai aur Ollama me abhi koi local model download nahi hai. Settings me jaakar 'Pull Model' daba do, tab offline brain chalu ho jayega."
    };
  }

  const model = status.activeModel;
  const messages: OllamaChatMessage[] = [
    { role: "system", content: opts.systemPrompt },
    ...opts.history.slice(-8).map((m) => ({ role: m.role, content: m.content })),
    { role: "user", content: opts.userText }
  ];
  const toolsUsed: string[] = [];

  for (let step = 0; step < 3; step++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    let data: any = null;
    try {
      const payload: any = {
        model,
        messages,
        stream: false,
        options: { temperature: 0.35 }
      };
      // Include tools unless a previous retry already detected a model without tool support
      if (step === 0 || toolsUsed.length > 0) {
        payload.tools = OFFLINE_TOOLS_OLLAMA;
      }
      let res = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      if (res.status === 400 && payload.tools) {
        delete payload.tools;
        res = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller.signal
        });
      }
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        return { ok: false, model, toolsUsed, reply: `Ollama local error: HTTP ${res.status} ${errBody.slice(0, 120)}` };
      }
      data = await res.json();
    } catch (err: any) {
      return { ok: false, model, toolsUsed, reply: `Offline brain timeout: ${err?.message || err}` };
    } finally {
      clearTimeout(timer);
    }

    const assistantMsg = data?.message || {};
    const toolCalls = Array.isArray(assistantMsg.tool_calls) ? assistantMsg.tool_calls : [];
    if (toolCalls.length === 0) {
      const finalReply = String(assistantMsg.content || "").trim();
      return {
        ok: true,
        model,
        toolsUsed,
        reply: redactSecrets(finalReply || "Theek hai boss.")
      };
    }

    messages.push({
      role: "assistant",
      content: String(assistantMsg.content || ""),
      tool_calls: toolCalls
    });

    for (const tc of toolCalls.slice(0, 3)) {
      const fnName = String(tc?.function?.name || "").trim();
      if (!fnName) continue;
      let fnArgs: Record<string, any> = {};
      const rawArgs = tc?.function?.arguments;
      if (typeof rawArgs === "string") {
        try { fnArgs = JSON.parse(rawArgs); } catch { }
      } else if (rawArgs && typeof rawArgs === "object") {
        fnArgs = rawArgs;
      }
      toolsUsed.push(fnName);
      let toolOut: any;
      try {
        toolOut = await opts.executeTool(fnName, fnArgs);
      } catch (e: any) {
        toolOut = { ok: false, error: e?.message || String(e) };
      }
      messages.push({
        role: "tool",
        content: JSON.stringify(toolOut).slice(0, 3500)
      });
    }
  }

  const last = messages[messages.length - 1]?.content || "Done boss.";
  return { ok: true, model, toolsUsed, reply: last.slice(0, 400) };
}
