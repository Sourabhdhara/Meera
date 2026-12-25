// Audio conversions between Web Audio PCM and Gemini Live WebSocket
function floatTo16BitPCM(input) {
  const output = new ArrayBuffer(input.length * 2);
  const view = new DataView(output);
  let offset = 0;
  for (let i = 0; i < input.length; i++, offset += 2) {
    let s = Math.max(-1, Math.min(1, input[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return output;
}

function pcm16Base64ToFloat32(base64, pendingByte = null) {
  const normalized = String(base64 || '').replace(/-/g, '+').replace(/_/g, '/');
  const binaryString = window.atob(normalized);
  const hasPending = pendingByte !== null && pendingByte !== undefined;
  const totalBytes = binaryString.length + (hasPending ? 1 : 0);
  const usableBytes = totalBytes - (totalBytes % 2);
  const numSamples = usableBytes / 2;
  const float32 = new Float32Array(numSamples);
  const byteAt = (idx) => (hasPending ? (idx === 0 ? pendingByte : binaryString.charCodeAt(idx - 1)) : binaryString.charCodeAt(idx));
  for (let i = 0; i < numSamples; i++) {
    const low = byteAt(i * 2);
    const high = byteAt(i * 2 + 1);
    let sample = (high << 8) | low;
    if (sample >= 0x8000) sample -= 0x10000;
    float32[i] = sample / 32768.0;
  }
  const nextPendingByte = totalBytes % 2 === 1 ? byteAt(totalBytes - 1) : null;
  return { float32, nextPendingByte };
}

function arrayBufferToBase64(buffer) {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return window.btoa(binary);
}

class MeeraLiveClient {
  constructor(options = {}) {
    this.ws = null;
    this.inputAudioCtx = null;
    this.outputAudioCtx = null;
    this.micStream = null;
    this.micSourceNode = null;
    this.micFilterNode = null;
    this.micProcessorNode = null;
    this.micMuteNode = null;
    this.outputGainNode = null;
    this.playerWorkletNode = null;
    this.workletReady = false;
    this.nextStartTime = 0;
    this.activeSources = [];
    this._pendingPcmByte = null;
    this.serverTurnActive = false;
    this._lastAudioChunkAt = 0;
    this.echoGraceUntil = 0;
    this._bargeInStreak = 0;
    this._bargeInHoldFrames = 0;
    this._bargeInPreFrames = [];
    this._isOutputDucked = false;
    this._speechHoldFrames = 0;
    this._speechAttackStreak = 0;
    this._noiseFloorRms = 0.005;
    this._preSpeechFrames = [];
    this._preConnectAudioQueue = [];
    this._offlineRetryTimer = null;
    this._learnedPrebufferSec = 0.28;
    this._learnedResumePrebufferSec = 0.35;
    try {
      const savedPre = Number(localStorage.getItem('meera.prebufferSec.v2'));
      const savedRes = Number(localStorage.getItem('meera.resumePrebufferSec.v2'));
      if (Number.isFinite(savedPre) && savedPre >= 0.20 && savedPre <= 0.75) this._learnedPrebufferSec = savedPre;
      if (Number.isFinite(savedRes) && savedRes >= 0.22 && savedRes <= 0.85) this._learnedResumePrebufferSec = savedRes;
    } catch {}
    this.currentState = 'disconnected'; // 'disconnected' | 'connecting' | 'listening' | 'speaking'
    this.isActivated = false;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this._toggling = false;

    this.onStateChange = options.onStateChange || (() => {});
    this.onTranscription = options.onTranscription || (() => {});
    this.onError = options.onError || (() => {});
  }

  getState() {
    return this.currentState;
  }

  isAwake() {
    return this.currentState !== 'disconnected';
  }

  setState(state) {
    this.currentState = state;
    this.onStateChange(state);
  }

  sendVideoFrame(base64Jpeg) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.currentState !== 'disconnected') {
      this.ws.send(JSON.stringify({ type: 'video', video: base64Jpeg }));
    }
  }

  teardownAudio() {
    if (this.micStream) {
      this.micStream.getTracks().forEach((track) => { try { track.stop(); } catch {} });
      this.micStream = null;
    }
    if (this.micProcessorNode) {
      try {
        this.micProcessorNode.onaudioprocess = null;
        this.micProcessorNode.disconnect();
      } catch {}
      this.micProcessorNode = null;
    }
    if (this.micMuteNode) {
      try { this.micMuteNode.disconnect(); } catch {}
      this.micMuteNode = null;
    }
    if (this.micFilterNode) {
      try { this.micFilterNode.disconnect(); } catch {}
      this.micFilterNode = null;
    }
    if (this.micSourceNode) {
      try { this.micSourceNode.disconnect(); } catch {}
      this.micSourceNode = null;
    }
    if (this.inputAudioCtx) {
      const inCtx = this.inputAudioCtx;
      this.inputAudioCtx = null;
      try { inCtx.close().catch(() => {}); } catch {}
    }
    if (this.outputAudioCtx) {
      this.setOutputDucking(false);
      try {
        if (this.playerWorkletNode) {
          this.playerWorkletNode.port.postMessage({ type: 'clear' });
          this.playerWorkletNode.disconnect();
        }
      } catch {}
      this.playerWorkletNode = null;
      this.workletReady = false;
      const outCtx = this.outputAudioCtx;
      this.outputAudioCtx = null;
      try { outCtx.close().catch(() => {}); } catch {}
    }
    this.activeSources.forEach((src) => {
      try { src.stop(); } catch {}
    });
    this.activeSources = [];
    this.nextStartTime = 0;
  }

  async connect() {
    if (this.isActivated && this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    if (this.ws) {
      const oldWs = this.ws;
      this.ws = null;
      try {
        oldWs.onopen = null;
        oldWs.onmessage = null;
        oldWs.onerror = null;
        oldWs.onclose = null;
        oldWs.close();
      } catch {}
    }
    this.teardownAudio();
    this.isActivated = true;
    this.setState('connecting');

    try {
      const socket = new WebSocket('ws://127.0.0.1:3000/live');
      this.ws = socket;
      socket.binaryType = 'blob';

      socket.onopen = async () => {
        console.log('[Meera Live] Connected to backend WebSocket');
        try {
          if (!this.isActivated || this.ws !== socket) return;
          this.reconnectAttempts = 0;
          this.teardownAudio();

          const AudioContextClass = window.AudioContext || window.webkitAudioContext;
          if (!AudioContextClass) throw new Error('Web Audio API not supported');

          this.inputAudioCtx = new AudioContextClass({ sampleRate: 16000 });
          this.outputAudioCtx = new AudioContextClass({ latencyHint: 'playback' });

          const audioResumes = Promise.race([
            Promise.all([
              this.inputAudioCtx.state === 'suspended' ? this.inputAudioCtx.resume().catch(() => {}) : Promise.resolve(),
              this.outputAudioCtx.state === 'suspended' ? this.outputAudioCtx.resume().catch(() => {}) : Promise.resolve()
            ]),
            new Promise((r) => setTimeout(r, 900))
          ]);

          this.outputGainNode = this.outputAudioCtx.createGain();
          this.outputGainNode.connect(this.outputAudioCtx.destination);
          this.playerWorkletNode = null;
          this.workletReady = false;

          // Acquire mic stream without stalling on outputAudioCtx resume/worklet setup.
          if (this.outputAudioCtx.audioWorklet) {
            void (async () => {
              try {
                await audioResumes;
                if (!this.isActivated || this.ws !== socket || !this.outputAudioCtx) return;
                await this.outputAudioCtx.audioWorklet.addModule('./pcm-player-worklet.js');
                if (!this.isActivated || this.ws !== socket || !this.outputAudioCtx || this.playerWorkletNode) return;
                this.playerWorkletNode = new AudioWorkletNode(this.outputAudioCtx, 'meera-pcm-player', {
                  numberOfInputs: 0,
                  numberOfOutputs: 1,
                  outputChannelCount: [1]
                });
                this.playerWorkletNode.connect(this.outputGainNode);
                this.playerWorkletNode.port.onmessage = (ev) => {
                  const d = ev.data;
                  if (!d) return;
                  if (typeof d.prebufferSec === 'number') {
                    this._learnedPrebufferSec = d.prebufferSec;
                    try { localStorage.setItem('meera.prebufferSec.v2', String(d.prebufferSec)); } catch {}
                  }
                  if (typeof d.resumePrebufferSec === 'number') {
                    this._learnedResumePrebufferSec = d.resumePrebufferSec;
                    try { localStorage.setItem('meera.resumePrebufferSec.v2', String(d.resumePrebufferSec)); } catch {}
                  }
                  if (d.type === 'underrun') {
                    this.sendDiag('worklet_underrun', { count: d.count, prebufferMs: d.prebufferMs });
                  } else if (d.type === 'drained') {
                    if (!this.serverTurnActive && this.currentState === 'speaking') {
                      this.echoGraceUntil = Date.now() + 420;
                      this._pendingPcmByte = null;
                      this.setOutputDucking(false);
                      this.setState('listening');
                    }
                  }
                };
                try {
                  this.playerWorkletNode.port.postMessage({
                    type: 'config',
                    prebufferSec: this._learnedPrebufferSec,
                    resumePrebufferSec: this._learnedResumePrebufferSec
                  });
                } catch {}
                this.workletReady = true;
                this.sendDiag('audio_player_mode', { mode: 'worklet', outputRate: this.outputAudioCtx.sampleRate });
              } catch (wkErr) {
                this.workletReady = false;
                this.playerWorkletNode = null;
                this.sendDiag('audio_player_mode', { mode: 'fallback_buffer_source', err: wkErr?.message || String(wkErr) });
              }
            })();
          }

          const micTask = (async () => {
            await Promise.race([
              this.inputAudioCtx.state === 'suspended' ? this.inputAudioCtx.resume().catch(() => {}) : Promise.resolve(),
              new Promise((r) => setTimeout(r, 800))
            ]);
            try {
              try {
                return await navigator.mediaDevices.getUserMedia({
                  audio: {
                    channelCount: 1,
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true
                  }
                });
              } catch {
                return await navigator.mediaDevices.getUserMedia({
                  audio: true
                });
              }
            } catch (e) {
              console.warn('[Meera Live] Mic not accessible, using silent link:', e);
              this.sendDiag('mic_error', { err: e?.message || String(e) });
              return this.inputAudioCtx.createMediaStreamDestination().stream;
            }
          })();

          const stream = await micTask;

          if (!this.isActivated || this.ws !== socket || !this.inputAudioCtx || !this.outputAudioCtx) {
            stream.getTracks().forEach((track) => { try { track.stop(); } catch {} });
            return;
          }

          this.micStream = stream;
          try {
            const track = stream.getAudioTracks()[0];
            const micLabel = track?.label || 'unknown';
            if (this._lastMicLabel && this._lastMicLabel !== micLabel) {
              // New mic/headphone detected -> reset adaptive noise floor for clean re-calibration
              this._noiseFloorRms = 0.006;
            }
            this._lastMicLabel = micLabel;
            this.sendDiag('mic_active', {
              label: micLabel,
              enabled: Boolean(track?.enabled),
              muted: Boolean(track?.muted),
              readyState: track?.readyState || 'unknown',
              settings: track?.getSettings ? track.getSettings() : undefined
            });
          } catch {}
          this._micPeakSample = 0;
          this._micDiagSentAt = Date.now();
          this.micSourceNode = this.inputAudioCtx.createMediaStreamSource(this.micStream);
          // 85Hz high-pass removes fan/desk rumble so quiet vowels stay crisp for ASR
          this.micFilterNode = this.inputAudioCtx.createBiquadFilter();
          this.micFilterNode.type = 'highpass';
          this.micFilterNode.frequency.value = 85;
          // Smaller frames reduce the time before Gemini receives the end of a
          // spoken phrase. 1024 samples at 16 kHz is ~64 ms vs ~128 ms.
          this.micProcessorNode = this.inputAudioCtx.createScriptProcessor(1024, 1, 1);

          this.micSourceNode.connect(this.micFilterNode);
          this.micFilterNode.connect(this.micProcessorNode);
          // Route through a retained zero-gain node so Chromium GC never collects the mic processor
          this.micMuteNode = this.inputAudioCtx.createGain();
          this.micMuteNode.gain.value = 0;
          this.micProcessorNode.connect(this.micMuteNode);
          this.micMuteNode.connect(this.inputAudioCtx.destination);

          this.micProcessorNode.onaudioprocess = (e) => {
            // Ensure speaker output buffer for mic processor is completely silent
            const outBuffer = e.outputBuffer.getChannelData(0);
            outBuffer.fill(0);

            if (this.currentState === 'disconnected') return;

            const inputData = e.inputBuffer.getChannelData(0);

            // Calculate real-time input energy (RMS)
            let sumSquares = 0;
            for (let i = 0; i < inputData.length; i++) {
              sumSquares += inputData[i] * inputData[i];
            }
            const rms = Math.sqrt(sumSquares / inputData.length);
            if (rms > (this._micPeakSample || 0)) this._micPeakSample = rms;
            if (this._micDiagSentAt && Date.now() - this._micDiagSentAt >= 4000) {
              const peak = Number((this._micPeakSample || 0).toFixed(4));
              this.sendDiag('mic_level', { peakRms: peak, noiseFloor: Number((this._noiseFloorRms || 0).toFixed(4)) });
              this._micDiagSentAt = 0;
            }

            // Buffer startup speech captured while Gemini Live is still connecting so first words are never lost.
            if (this.currentState === 'connecting') {
              const connectThresh = Math.max(0.017, Math.min(0.036, this._noiseFloorRms * 2.8));
              if (rms >= connectThresh || this._speechHoldFrames > 0) {
                if (rms >= connectThresh) this._speechHoldFrames = 3;
                else this._speechHoldFrames--;
                this._preConnectAudioQueue.push({ samples: new Float32Array(inputData), isSpeech: true });
                if (this._preConnectAudioQueue.length > 36) this._preConnectAudioQueue.shift();
              } else if (rms > 0.0005 && rms < 0.018) {
                this._noiseFloorRms = Math.max(0.003, Math.min(0.013, this._noiseFloorRms * 0.94 + rms * 0.06));
              }
              return;
            }

            // Real-Time Interruption (Barge-In) & Echo-Tail Guard:
            // Prioritize close-mic speech and ignore distant background voices / room noise.
            const hasQueuedAudio = this.workletReady
              ? (this.currentState === 'speaking')
              : (this.activeSources.length > 0);
            const isAudioStreaming =
              hasQueuedAudio ||
              (this.serverTurnActive && (Date.now() - this._lastAudioChunkAt < 1200));
            const isEchoProtected =
              this.currentState === 'speaking' ||
              isAudioStreaming ||
              Date.now() < this.echoGraceUntil;

            const bargeInRmsThreshold = Math.max(0.072, this._noiseFloorRms * 5.2);
            const strongBargeInThreshold = Math.max(0.105, bargeInRmsThreshold * 1.45);
            let bargeInPreToSend = null;
            if (isEchoProtected) {
              if (this._bargeInHoldFrames > 0) {
                if (rms >= bargeInRmsThreshold) {
                  this._bargeInHoldFrames = Math.max(this._bargeInHoldFrames, 10);
                } else if (rms >= 0.042) {
                  this._bargeInHoldFrames--;
                } else {
                  this._bargeInHoldFrames = Math.max(0, this._bargeInHoldFrames - 2);
                }
                if (this._bargeInHoldFrames === 0) {
                  this.setOutputDucking(false);
                }
              } else if (rms >= bargeInRmsThreshold) {
                this._bargeInStreak += (rms >= strongBargeInThreshold && this._bargeInStreak > 0 ? 2 : 1);
                if (this._bargeInStreak >= 5) {
                  // Sustained ~256-320ms close-mic user speech detected -> allow deliberate barge-in & duck speaker
                  this._bargeInStreak = 0;
                  this._bargeInHoldFrames = 10;
                  bargeInPreToSend = this._bargeInPreFrames;
                  this._bargeInPreFrames = [];
                  this.setOutputDucking(true);
                  if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                    try { this.ws.send(JSON.stringify({ type: 'bargeIn' })); } catch {}
                  }
                } else {
                  // Only cache preceding above-threshold frame so speaker residual echo never leaks into Gemini
                  this._bargeInPreFrames.push(new Float32Array(inputData));
                  if (this._bargeInPreFrames.length > 1) this._bargeInPreFrames.shift();
                  return;
                }
              } else {
                // Strict reset prevents intermittent speaker/distant peaks from accumulating into false interruption
                this._bargeInStreak = 0;
                this._bargeInPreFrames = [];
                return;
              }
            } else {
              this._bargeInStreak = 0;
              this._bargeInHoldFrames = 0;
              this._bargeInPreFrames = [];
              if (this._isOutputDucked) this.setOutputDucking(false);
            }

            // While listening, keep quiet lead/rear-jack mics audible (autoGainControl=true)
            // while still gating dead-silent room floor.
            let frameToSend = inputData;
            let preFramesToSend = [];
            if (!isEchoProtected) {
              const speechThreshold = Math.max(0.008, Math.min(0.042, this._noiseFloorRms * 2.5));
              const strongOnsetThreshold = Math.max(0.012, speechThreshold * 1.4);
              if (rms >= strongOnsetThreshold) {
                this._speechAttackStreak = Math.min(3, this._speechAttackStreak + 2);
                if (this._speechAttackStreak >= 3 || this._speechHoldFrames > 0) {
                  if (this._speechHoldFrames === 0 && this._preSpeechFrames.length > 0) {
                    preFramesToSend = this._preSpeechFrames;
                  }
                  this._preSpeechFrames = [];
                  this._speechHoldFrames = 2;
                } else {
                  this._preSpeechFrames.push(new Float32Array(inputData));
                  if (this._preSpeechFrames.length > 2) this._preSpeechFrames.shift();
                  frameToSend = new Float32Array(inputData.length);
                }
              } else if (rms >= speechThreshold) {
                this._speechAttackStreak++;
                if (this._speechAttackStreak >= 3 || this._speechHoldFrames > 0) {
                  if (this._speechHoldFrames === 0 && this._preSpeechFrames.length > 0) {
                    preFramesToSend = this._preSpeechFrames;
                  }
                  this._preSpeechFrames = [];
                  this._speechHoldFrames = 2;
                } else {
                  this._preSpeechFrames.push(new Float32Array(inputData));
                  if (this._preSpeechFrames.length > 2) this._preSpeechFrames.shift();
                  frameToSend = new Float32Array(inputData.length);
                }
              } else {
                this._speechAttackStreak = 0;
                this._preSpeechFrames.push(new Float32Array(inputData));
                if (this._preSpeechFrames.length > 2) this._preSpeechFrames.shift();
                if (this._speechHoldFrames > 0) {
                  this._speechHoldFrames--;
                } else {
                  if (rms > 0.0005 && rms < 0.028) {
                    this._noiseFloorRms = Math.max(
                      0.003,
                      Math.min(0.018, this._noiseFloorRms * 0.94 + rms * 0.06)
                    );
                  }
                  frameToSend = new Float32Array(inputData.length);
                }
              }
            } else {
              this._speechAttackStreak = 0;
              this._preSpeechFrames = [];
            }

            const isActiveSpeechFrame = isEchoProtected || frameToSend === inputData;
            if (bargeInPreToSend && bargeInPreToSend.length > 0) {
              for (const preFrame of bargeInPreToSend) {
                this.sendPcmFrame(preFrame, true);
              }
            }
            if (preFramesToSend.length > 0) {
              for (const preFrame of preFramesToSend) {
                this.sendPcmFrame(preFrame, true);
              }
            }
            this.sendPcmFrame(frameToSend, isActiveSpeechFrame);
          };

          if (this.isActivated && this.ws === socket && this.currentState === 'connecting') {
            this.setState('listening');
          }
        } catch (audioErr) {
          console.error('[Meera Live] Audio initialization failed:', audioErr);
          this.onError(`Audio error: ${audioErr.message}`);
          this.disconnect();
        }
      };

      socket.onmessage = async (event) => {
        if (this.ws !== socket) return;
        try {
          const rawText = typeof event.data === 'string' ? event.data : await event.data.text();
          const msg = JSON.parse(rawText);

          if (msg.type === 'error') {
            console.error('[Meera Live] Server error:', msg.error);
            this.onError(msg.error);
            this.disconnect();
            return;
          }
          if (msg.type === 'status') {
            console.log('[Meera WS Status]:', msg.status);
            if (msg.status === 'connected') {
              this.serverTurnActive = false;
              this._lastAudioChunkAt = 0;
              this.echoGraceUntil = 0;
              if (this._offlineRetryTimer) {
                clearTimeout(this._offlineRetryTimer);
                this._offlineRetryTimer = null;
              }
              if (this._preConnectAudioQueue.length > 0) {
                const buffered = this._preConnectAudioQueue.splice(0);
                for (const item of buffered) {
                  this.sendPcmFrame(item.samples, item.isSpeech);
                }
              }
              this.setState('listening');
            } else if (msg.status === 'reconnecting') {
              this.serverTurnActive = false;
              this._lastAudioChunkAt = 0;
              this.setState('connecting');
            } else if (msg.status === 'offline_active') {
              this.serverTurnActive = false;
              this._lastAudioChunkAt = 0;
              this.echoGraceUntil = 0;
              if (this._offlineRetryTimer) {
                clearTimeout(this._offlineRetryTimer);
                this._offlineRetryTimer = null;
              }
              if (this._preConnectAudioQueue.length > 0) {
                const buffered = this._preConnectAudioQueue.splice(0);
                for (const item of buffered) {
                  this.sendPcmFrame(item.samples, item.isSpeech);
                }
              }
              this.setState('listening');
            } else if (msg.status === 'offline') {
              this.serverTurnActive = false;
              this._lastAudioChunkAt = 0;
              this.setState('offline');
              if (this.isActivated && !this._offlineRetryTimer) {
                this._offlineRetryTimer = setTimeout(() => {
                  this._offlineRetryTimer = null;
                  if (this.isActivated && this.currentState === 'offline') {
                    this.disconnect();
                    this.connect();
                  }
                }, 10000);
              }
            } else if (msg.status === 'session_closed') {
              this.serverTurnActive = false;
              this._lastAudioChunkAt = 0;
              this.disconnect();
            }
            return;
          }
          if (msg.type === 'audio' && msg.audio) {
            this.serverTurnActive = true;
            this._lastAudioChunkAt = Date.now();
            this.echoGraceUntil = 0;
            this.playAudioPCMChunk(msg.audio, msg.sampleRate);
          }
          if (msg.type === 'interrupted') {
            console.log('[Meera] Interrupted');
            this.handleInterruption();
          }
          if (msg.type === 'turnComplete') {
            console.log('[Meera] Turn complete');
            this.serverTurnActive = false;
            if (this.workletReady && this.playerWorkletNode) {
              try { this.playerWorkletNode.port.postMessage({ type: 'flush' }); } catch {}
            } else {
              setTimeout(() => {
                if (!this.serverTurnActive && this.activeSources.length === 0 && this.currentState === 'speaking') {
                  this.echoGraceUntil = Date.now() + 340;
                  this.nextStartTime = 0;
                  this._pendingPcmByte = null;
                  this.setOutputDucking(false);
                  this.setState('listening');
                }
              }, 140);
            }
          }
          if (msg.type === 'transcription') {
            console.log(`[Meera Transcription] ${msg.role}: ${msg.text}`);
            this.onTranscription(msg.role, msg.text);
          }
          if (msg.type === 'notification') {
            console.log('[Meera Notification Packet]:', msg);
            if (window.meera && window.meera.showNotification) {
              window.meera.showNotification(msg.title, msg.message, msg.duration);
            }
          }
          if (msg.type === 'character_theme_changed' && msg.theme) {
            document.body.dataset.theme = msg.theme;
            localStorage.setItem('meera.characterTheme', msg.theme);
          }
          if (msg.type === 'study_board' && msg.payload) {
            if (msg.payload.action === 'close') {
              window.meera?.closeStudyBoard?.();
            } else {
              window.meera?.openStudyBoard?.(msg.payload);
            }
          }
          if (msg.type === 'toolCall') {
            this.handleToolCall(msg);
          }
        } catch (parseErr) {
          console.error('[Meera Live] Packet parse error:', parseErr);
        }
      };

      socket.onerror = (err) => {
        if (this.ws !== socket) return;
        console.error('[Meera Live] WebSocket transport error:', err);
        // Let onclose perform the reconnect. Calling disconnect here clears
        // isActivated and prevents the retry path from ever running.
        this.setState('disconnected');
      };

      socket.onclose = () => {
        if (this.ws !== socket) return;
        console.log('[Meera Live] WebSocket closed');
        this.ws = null;
        this.teardownAudio();
        if (this.isActivated) {
          this.setState('disconnected');
          this.reconnectAttempts++;
          const delay = Math.min(5000, 450 * Math.pow(1.5, this.reconnectAttempts - 1));
          console.log(`[Meera Live] Reconnecting in ${(delay / 1000).toFixed(1)}s (attempt ${this.reconnectAttempts})...`);
          if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
          this.reconnectTimer = setTimeout(() => {
            if (this.isActivated && (this.currentState === 'disconnected' || !this.ws)) {
              this.connect();
            }
          }, delay);
        } else {
          this.disconnect();
        }
      };
    } catch (err) {
      console.error('[Meera Live] Connection error:', err);
      this.disconnect();
    }
  }

  handleToolCall(msg) {
    const { callId, name, args } = msg;
    console.log(`[Meera Live] Tool call forwarded: ${name}`, args);
    this.sendToolResponse(callId, name, { error: `Tool ${name} is handled locally.` });
  }

  sendDiag(eventName, detail = {}) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'diag', event: eventName, detail }));
      } catch {}
    }
  }

  sendPcmFrame(floatSamples, isSpeech = true) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const pcmBuffer = floatTo16BitPCM(floatSamples);
    this.ws.send(JSON.stringify({
      audio: arrayBufferToBase64(pcmBuffer),
      sampleRate: this.inputAudioCtx?.sampleRate || 16000,
      speech: isSpeech
    }));
  }

  setOutputDucking(ducked) {
    const nextDucked = Boolean(ducked);
    if (this._isOutputDucked === nextDucked) return;
    this._isOutputDucked = nextDucked;
    if (!this.outputGainNode || !this.outputAudioCtx) return;
    const targetGain = nextDucked ? 0.24 : 1.0;
    try {
      const now = this.outputAudioCtx.currentTime;
      this.outputGainNode.gain.setTargetAtTime(targetGain, now, nextDucked ? 0.015 : 0.04);
    } catch {
      try { this.outputGainNode.gain.value = targetGain; } catch {}
    }
  }

  sendToolResponse(callId, name, output) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'toolResponse', id: callId, name, output }));
    }
  }

  handleInterruption() {
    this.setOutputDucking(false);
    if (this.playerWorkletNode) {
      try { this.playerWorkletNode.port.postMessage({ type: 'clear' }); } catch {}
    }
    this.activeSources.forEach((src) => {
      try { src.stop(); } catch {}
    });
    this.activeSources = [];
    this.nextStartTime = 0;
    this._pendingPcmByte = null;
    this.serverTurnActive = false;
    this._lastAudioChunkAt = 0;
    this.echoGraceUntil = 0;
    this._bargeInStreak = 0;
    this._bargeInHoldFrames = 0;
    this._bargeInPreFrames = [];
    this._speechHoldFrames = 0;
    this._speechAttackStreak = 0;
    this._preSpeechFrames = [];
    this.setState('listening');
  }

  playAudioPCMChunk(base64Audio, sampleRate = 24000) {
    if (!this.outputAudioCtx || !this.outputGainNode) return;
    try {
      if (this.outputAudioCtx.state === 'suspended') {
        this.sendDiag('output_ctx_suspended', {});
        this.outputAudioCtx.resume().catch(() => {});
      }
      const { float32, nextPendingByte } = pcm16Base64ToFloat32(base64Audio, this._pendingPcmByte);
      this._pendingPcmByte = nextPendingByte;
      if (!float32 || float32.length === 0) return;

      this.setState('speaking');
      const parsedRate = Number(sampleRate);
      const bufferRate = Number.isFinite(parsedRate) && parsedRate >= 8000 && parsedRate <= 96000 ? Math.round(parsedRate) : 24000;

      if (this.workletReady && this.playerWorkletNode) {
        this.playerWorkletNode.port.postMessage(
          { type: 'push', samples: float32, rate: bufferRate },
          [float32.buffer]
        );
        return;
      }

      const buffer = this.outputAudioCtx.createBuffer(1, float32.length, bufferRate);
      buffer.getChannelData(0).set(float32);

      const source = this.outputAudioCtx.createBufferSource();
      source.buffer = buffer;
      source.connect(this.outputGainNode);

      const currentTime = this.outputAudioCtx.currentTime;
      // Cushion 140ms initial pre-buffer and 65ms underrun recovery on Windows fallback path
      if (this.nextStartTime <= 0) {
        this.nextStartTime = currentTime + 0.14;
      } else if (this.nextStartTime < currentTime) {
        this.sendDiag('fallback_underrun', { lateMs: Math.round((currentTime - this.nextStartTime) * 1000) });
        this.nextStartTime = currentTime + 0.065;
      }
      source.start(this.nextStartTime);
      this.nextStartTime += buffer.duration;

      source.onended = () => {
        const index = this.activeSources.indexOf(source);
        if (index > -1) this.activeSources.splice(index, 1);
        if (this.activeSources.length === 0 && this.currentState === 'speaking') {
          // Wait for server turnComplete before opening mic gate, plus 220ms room echo decay grace.
          setTimeout(() => {
            if (!this.serverTurnActive && this.activeSources.length === 0 && this.currentState === 'speaking') {
              this.echoGraceUntil = Date.now() + 340;
              this.setOutputDucking(false);
              this.setState('listening');
              this.nextStartTime = 0;
              this._pendingPcmByte = null;
            }
          }, 120);
        }
      };

      this.activeSources.push(source);
    } catch (e) {
      this.sendDiag('pcm_playback_error', { err: e?.message || String(e) });
      console.error('[Meera Live] PCM chunk playback error:', e);
    }
  }

  disconnect() {
    this.isActivated = false;
    this.reconnectAttempts = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this._offlineRetryTimer) {
      clearTimeout(this._offlineRetryTimer);
      this._offlineRetryTimer = null;
    }
    this._preConnectAudioQueue = [];
    this.setState('disconnected');

    if (this.ws) {
      const oldWs = this.ws;
      this.ws = null;
      try {
        oldWs.onopen = null;
        oldWs.onmessage = null;
        oldWs.onerror = null;
        oldWs.onclose = null;
        oldWs.close();
      } catch {}
    }
    this.teardownAudio();
    this._pendingPcmByte = null;
    this.serverTurnActive = false;
    this._lastAudioChunkAt = 0;
    this.echoGraceUntil = 0;
    this._bargeInStreak = 0;
    this._bargeInHoldFrames = 0;
    this._bargeInPreFrames = [];
    this._isOutputDucked = false;
    this._speechHoldFrames = 0;
    this._speechAttackStreak = 0;
    this._noiseFloorRms = 0.005;
    this._preSpeechFrames = [];
  }

  toggleAwaken() {
    if (this._toggling) return;
    this._toggling = true;
    setTimeout(() => { this._toggling = false; }, 350);

    if (this.isAwake()) {
      console.log('[Meera] Switching to Sleep mode...');
      this.disconnect();
    } else {
      console.log('[Meera] Awakening Meera...');
      this.connect();
    }
  }
}

window.MeeraLiveClient = MeeraLiveClient;

