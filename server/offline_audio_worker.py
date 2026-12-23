#!/usr/bin/env python3
"""
MEERA Offline Whisper STT Worker
Checks faster-whisper / openai-whisper availability and transcribes WAV audio
locally with zero internet access. Supports persistent daemon mode so the
Whisper model stays warm in RAM across turns.
"""
import importlib.util
import json
import os
import sys


def detect_backend() -> str:
    if importlib.util.find_spec("faster_whisper") is not None:
        return "faster_whisper"
    if importlib.util.find_spec("whisper") is not None:
        return "openai_whisper"
    return "none"


def main() -> None:
    if "--check" in sys.argv:
        backend = detect_backend()
        sys.stdout.write(json.dumps({"ok": True, "backend": backend}))
        sys.stdout.flush()
        return

    model_size = os.environ.get("MEERA_WHISPER_MODEL", "base").strip() or "base"
    backend = detect_backend()
    if backend == "none":
        sys.stdout.write(json.dumps({"ok": False, "backend": "none", "error": "Neither faster_whisper nor whisper is installed."}) + "\n")
        sys.stdout.flush()
        return

    model = None
    try:
        if backend == "faster_whisper":
            from faster_whisper import WhisperModel
            model = WhisperModel(model_size, device="cpu", compute_type="int8")
        else:
            import whisper
            model = whisper.load_model(model_size, device="cpu")
    except Exception as exc:
        sys.stdout.write(json.dumps({"ok": False, "backend": backend, "error": f"Failed loading Whisper ({model_size}): {exc}"}) + "\n")
        sys.stdout.flush()
        return

    sys.stdout.write(json.dumps({"ok": True, "ready": True, "backend": backend, "model": model_size}) + "\n")
    sys.stdout.flush()

    while True:
        line = sys.stdin.readline()
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as exc:
            sys.stdout.write(json.dumps({"ok": False, "error": f"Invalid JSON: {exc}"}) + "\n")
            sys.stdout.flush()
            continue

        if req.get("cmd") == "quit":
            break

        req_id = req.get("id")
        wav_path = str(req.get("wav_path") or "").strip()
        if not wav_path or not os.path.exists(wav_path):
            sys.stdout.write(json.dumps({"id": req_id, "ok": False, "error": "WAV file not found."}) + "\n")
            sys.stdout.flush()
            continue

        try:
            if backend == "faster_whisper":
                segments, info = model.transcribe(wav_path, beam_size=1, vad_filter=True)
                text = " ".join(seg.text.strip() for seg in segments if getattr(seg, "text", "").strip()).strip()
                lang = getattr(info, "language", "") or ""
            else:
                res = model.transcribe(wav_path, fp16=False)
                text = str(res.get("text") or "").strip()
                lang = str(res.get("language") or "")
            sys.stdout.write(json.dumps({"id": req_id, "ok": True, "backend": backend, "text": text, "language": lang}, ensure_ascii=False) + "\n")
        except Exception as exc:
            sys.stdout.write(json.dumps({"id": req_id, "ok": False, "backend": backend, "error": str(exc)}, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
