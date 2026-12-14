// Continuous PCM16 -> Float32 streaming ring buffer processor on Web Audio thread.
// Eliminates per-chunk AudioBufferSourceNode boundaries, float drift, and micro-drops.

class MeeraPcmPlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 24000 * 30; // 30 seconds at 24kHz so fast bursts never overflow
    this.ring = new Float32Array(this.capacity);
    this.readPos = 0; // fractional index into ring
    this.writePos = 0;
    this.buffered = 0;
    this.inputRate = 24000;
    this.started = false;
    this.flushing = false;
    this.underrunCount = 0;
    this.turnHadUnderrun = false;
    this.prebufferSec = 1.35; // ~1.35s cushion absorbs 700-1350ms Gemini stream gaps; short turns flush immediately on turnComplete
    this.resumePrebufferSec = 1.35; // Adaptively widens mid-turn after an underrun so playback doesn't stutter repeatedly
    this.fadeInLeft = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || !msg.type) return;

      if (msg.type === 'config') {
        if (typeof msg.prebufferSec === 'number' && msg.prebufferSec >= 1.15 && msg.prebufferSec <= 2.80) {
          this.prebufferSec = msg.prebufferSec;
        }
        if (typeof msg.resumePrebufferSec === 'number' && msg.resumePrebufferSec >= 1.15 && msg.resumePrebufferSec <= 2.40) {
          this.resumePrebufferSec = msg.resumePrebufferSec;
        }
      } else if (msg.type === 'push' && msg.samples) {
        const samples = msg.samples;
        if (typeof msg.rate === 'number' && msg.rate >= 8000 && msg.rate <= 96000) {
          this.inputRate = msg.rate;
        }
        this.flushing = false;
        const n = samples.length;
        // If ring overflows (>10s backlog), advance readPos smoothly rather than breaking playback
        if (this.buffered + n > this.capacity) {
          const drop = (this.buffered + n) - this.capacity;
          this.readPos = (this.readPos + drop) % this.capacity;
          this.buffered = Math.max(0, this.buffered - drop);
        }
        for (let i = 0; i < n; i++) {
          this.ring[this.writePos] = samples[i];
          this.writePos = (this.writePos + 1) % this.capacity;
        }
        this.buffered += n;

        const targetPrebuffer = this.turnHadUnderrun ? this.resumePrebufferSec : this.prebufferSec;
        const prebufferThreshold = Math.round(this.inputRate * targetPrebuffer);
        if (!this.started && this.buffered >= prebufferThreshold) {
          this.started = true;
          this.fadeInLeft = 96; // ~2ms smooth fade-in at 48kHz
        }
      } else if (msg.type === 'flush') {
        this.flushing = true;
        if (this.buffered > 0) {
          if (!this.started) {
            this.started = true;
            this.fadeInLeft = 96;
          }
        } else {
          if (!this.turnHadUnderrun) {
            if (this.prebufferSec > 1.15) this.prebufferSec = Math.max(1.15, this.prebufferSec - 0.05);
            if (this.resumePrebufferSec > 1.15) this.resumePrebufferSec = Math.max(1.15, this.resumePrebufferSec - 0.05);
          }
          this.turnHadUnderrun = false;
          this.port.postMessage({
            type: 'drained',
            prebufferSec: Number(this.prebufferSec.toFixed(2)),
            resumePrebufferSec: Number(this.resumePrebufferSec.toFixed(2))
          });
        }
      } else if (msg.type === 'clear') {
        this.readPos = 0;
        this.writePos = 0;
        this.buffered = 0;
        this.started = false;
        this.flushing = false;
        this.turnHadUnderrun = false;
        this.fadeInLeft = 0;
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0]?.[0];
    if (!out) return true;

    if (!this.started || this.buffered <= 0) {
      out.fill(0);
      return true;
    }

    const step = this.inputRate / sampleRate;
    let written = 0;

    for (let i = 0; i < out.length; i++) {
      if (this.buffered <= step) {
        // Ran dry before turn finished or finished draining after flush
        out.fill(0, i);
        if (this.flushing) {
          this.buffered = 0;
          this.readPos = 0;
          this.writePos = 0;
          this.started = false;
          this.flushing = false;
          if (!this.turnHadUnderrun) {
            if (this.prebufferSec > 1.15) this.prebufferSec = Math.max(1.15, this.prebufferSec - 0.05);
            if (this.resumePrebufferSec > 1.15) this.resumePrebufferSec = Math.max(1.15, this.resumePrebufferSec - 0.05);
          }
          this.turnHadUnderrun = false;
          this.port.postMessage({
            type: 'drained',
            prebufferSec: Number(this.prebufferSec.toFixed(2)),
            resumePrebufferSec: Number(this.resumePrebufferSec.toFixed(2))
          });
        } else {
          // Real mid-turn network gap underrun: widen BOTH next-turn prebuffer and
          // this turn's resume cushion so a jittery sentence doesn't drop 3+ times in a row.
          this.buffered = 0;
          this.readPos = 0;
          this.writePos = 0;
          this.started = false;
          this.turnHadUnderrun = true;
          this.prebufferSec = Math.min(2.80, this.prebufferSec + 0.40);
          this.resumePrebufferSec = Math.min(2.40, Math.max(this.resumePrebufferSec + 0.40, this.prebufferSec));
          this.underrunCount++;
          this.port.postMessage({
            type: 'underrun',
            count: this.underrunCount,
            prebufferMs: Math.round(this.prebufferSec * 1000),
            prebufferSec: Number(this.prebufferSec.toFixed(2)),
            resumePrebufferSec: Number(this.resumePrebufferSec.toFixed(2))
          });
        }
        return true;
      }

      const idx0 = Math.floor(this.readPos) % this.capacity;
      const nextIdx = (idx0 + 1) % this.capacity;
      const idx1 = nextIdx === this.writePos ? idx0 : nextIdx;
      const frac = this.readPos - Math.floor(this.readPos);
      const s0 = this.ring[idx0];
      const s1 = this.ring[idx1];
      let sample = s0 + (s1 - s0) * frac;
      if (this.fadeInLeft > 0) {
        sample *= (97 - this.fadeInLeft) / 96;
        this.fadeInLeft--;
      } else if (!this.flushing && this.buffered < 48) {
        sample *= Math.max(0, this.buffered / 48);
      }
      out[i] = sample;

      this.readPos = (this.readPos + step) % this.capacity;
      this.buffered -= step;
      written++;
    }

    if (this.buffered <= 0.001) {
      this.buffered = 0;
      this.readPos = 0;
      this.writePos = 0;
      if (this.flushing) {
        this.started = false;
        this.flushing = false;
        this.turnHadUnderrun = false;
        this.port.postMessage({
          type: 'drained',
          prebufferSec: Number(this.prebufferSec.toFixed(2)),
          resumePrebufferSec: Number(this.resumePrebufferSec.toFixed(2))
        });
      }
    }

    return true;
  }
}

registerProcessor('meera-pcm-player', MeeraPcmPlayerProcessor);
