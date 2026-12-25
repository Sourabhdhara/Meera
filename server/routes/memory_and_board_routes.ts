import type { Express } from "express";
import { GoogleGenAI } from "@google/genai";
import {
  loadMemories,
  searchMemories,
  addMemory,
  deleteMemory,
  callGeminiWithFallback
} from "../server_memory";
import { dbGetRecentEpisodes, dbInsertEpisode } from "../server_db";
import { keyMultiplexer } from "../key_vault";
import { logError } from "../utils/logger";

export interface MemoryAndBoardRoutesDeps {
  resolveBenKeyPool: () => { apiKeys: string[] };
}

export const sanitizeForClient = (list: any[]) => list.map(({ embedding, ...rest }) => rest);

export function registerMemoryAndBoardRoutes(app: Express, deps: MemoryAndBoardRoutesDeps): void {
  const { resolveBenKeyPool } = deps;

  app.get("/api/memories", async (_req, res) => {
    try {
      const memories = await loadMemories();
      res.json(sanitizeForClient(memories));
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/memories/search", async (req, res) => {
    try {
      const query = String(req.query.q || "");
      if (!query.trim()) {
        return res.json([]);
      }
      const results = await searchMemories(query);
      res.json(sanitizeForClient(results));
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/memories", async (req, res) => {
    try {
      const { category, text } = req.body;
      if (!category || !text) {
        return res.status(400).json({ error: "Category and text parameters are required." });
      }
      const newMemory = await addMemory(category, text);
      const { embedding, ...sanitized } = newMemory as any;
      res.status(201).json(sanitized);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.delete("/api/memories/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const success = await deleteMemory(id);
      res.json({ success });
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/episodes", async (req, res) => {
    try {
      const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : 10;
      const episodes = await dbGetRecentEpisodes(isNaN(limit) ? 10 : limit);
      res.json(episodes);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/episodes", async (req, res) => {
    try {
      const ep = req.body;
      if (!ep || !ep.title || !ep.summary) {
        return res.status(400).json({ error: "title and summary are required." });
      }
      const episode = {
        id: ep.id || ("ep_" + Math.random().toString(36).substring(2, 10)),
        title: ep.title,
        summary: ep.summary,
        keyTakeaways: Array.isArray(ep.keyTakeaways) ? ep.keyTakeaways : [],
        createdAt: ep.createdAt || new Date().toISOString()
      };
      await dbInsertEpisode(episode);
      res.json(episode);
    } catch (e: any) {
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/board/recognize-ink", async (req, res) => {
    try {
      const imageBase64 = String(req.body?.imageBase64 || "").replace(/^data:image\/\w+;base64,/, "").trim();
      if (!imageBase64) {
        return res.status(400).json({ ok: false, error: "imageBase64 is required." });
      }
      const keyPool = resolveBenKeyPool();
      const pinnedVoiceKey = keyMultiplexer.getPinnedKey("brain1:voice");
      const pinnedWorkerKey = keyMultiplexer.getPinnedKey("brain2:qwen");
      const isBgKey = (k: string) =>
        Boolean(k) &&
        (!pinnedVoiceKey || k !== pinnedVoiceKey) &&
        (!pinnedWorkerKey || k !== pinnedWorkerKey);
      const fallbackKeys = Array.from(new Set((keyPool.apiKeys || []).map((k) => String(k || "").trim()).filter(isBgKey)));
      const apiKey = fallbackKeys[0] || "";
      if (!apiKey) {
        logError("BOARD_OCR_NO_KEY: non-voice key pool empty");
        return res.json({ ok: false, kind: "drawing" });
      }
      const ai = new GoogleGenAI({ apiKey });
      const prompt = [
        "Classify this small handwritten/drawn whiteboard ink snippet strictly as JSON (no markdown):",
        '{"kind":"text"|"shape"|"drawing","text":"recognized word, letter, or number if text","shape":"circle"|"rect"|"triangle"|"diamond"|"ellipse"|"arrow"|"line"}',
        "If it looks like handwritten English/Hindi letters, digits, math symbol, or a short word/label, return kind='text' and exact 'text'.",
        "If it is a geometric shape (single or multi-stroke), return kind='shape' and 'shape'. Otherwise return kind='drawing'."
      ].join(" ");
      const ocrContents = [{ role: "user", parts: [{ inlineData: { data: imageBase64, mimeType: "image/png" } }, { text: prompt }] }];
      let result: any = null;
      try {
        result = await Promise.race([
          callGeminiWithFallback(
            ai,
            { contents: ocrContents },
            ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.8-flash"],
            "meera:board_ocr",
            apiKey
          ),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("OCR timeout")), 7500))
        ]);
      } catch (poolErr: any) {
        logError(`BOARD_OCR_POOL_FALLBACK: ${poolErr?.message || poolErr}`);
        for (const directKey of fallbackKeys.slice(0, 3)) {
          try {
            const directAi = new GoogleGenAI({ apiKey: directKey });
            result = await directAi.models.generateContent({
              model: "gemini-3.1-flash-lite",
              contents: ocrContents
            });
            if (result) break;
          } catch {}
        }
        if (!result) throw poolErr;
      }
      const raw = typeof result?.text === "function" ? result.text() : String(result?.text || "{}");
      const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
      const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
      const parsed = JSON.parse((jsonMatch ? jsonMatch[0] : cleaned) || "{}");
      return res.json({ ok: true, ...parsed });
    } catch (err: any) {
      logError(`BOARD_OCR_FAIL: ${err?.message || err}`);
      return res.json({ ok: false, kind: "drawing" });
    }
  });
}
