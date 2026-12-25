import type { Express } from "express";
import * as fs from "fs";
import * as path from "path";
import { getWhatsAppDir } from "../server_paths";
import type { McpManager } from "../mcp/manager";

export interface McpRoutesDeps {
  mcpManager: McpManager;
  getDynamicMcpTools: () => any[];
}

export function registerMcpRoutes(app: Express, deps: McpRoutesDeps): void {
  const { mcpManager, getDynamicMcpTools } = deps;

  app.get("/api/mcp/whatsapp/status", async (_req, res) => {
    try {
      const statusPath = path.join(getWhatsAppDir(), ".mcp-status.json");
      const status = fs.existsSync(statusPath)
        ? JSON.parse(fs.readFileSync(statusPath, "utf8"))
        : { state: "stopped", qr_required: false, qr: "" };
      if (status.pid && status.pid !== process.pid) {
        try { process.kill(Number(status.pid), 0); } catch { status.state = "stopped"; status.qr_required = false; status.qr = ""; }
      }
      res.json(status);
    } catch (error: any) { res.status(500).json({ error: error.message }); }
  });

  app.get("/api/mcp/whatsapp/tools", async (_req, res) => {
    res.json({
      tools: getDynamicMcpTools()
        .filter((tool: any) => tool.name.startsWith("mcp_whatsapp_"))
        .map((tool: any) => tool.name)
    });
  });

  app.get("/api/mcp/list", async (_req, res) => {
    try {
      const configs = await mcpManager.reconcile();
      res.json(configs.map((server: any) => ({ ...server, status: mcpManager.status(server.id) })));
    } catch (error: any) { res.status(500).json({ error: error.message }); }
  });

  app.post("/api/mcp/:id/start", async (req, res) => {
    try { res.json(await mcpManager.start(req.params.id)); } catch (error: any) { res.status(500).json({ error: error.message }); }
  });
  app.post("/api/mcp/:id/stop", async (req, res) => {
    try { res.json(await mcpManager.stop(req.params.id)); } catch (error: any) { res.status(500).json({ error: error.message }); }
  });
  app.post("/api/mcp/:id/restart", async (req, res) => {
    try { await mcpManager.stop(req.params.id); res.json(await mcpManager.start(req.params.id)); } catch (error: any) { res.status(500).json({ error: error.message }); }
  });

  app.post("/api/mcp/whatsapp/delink", async (_req, res) => {
    try {
      await mcpManager.stop("whatsapp");
      const waDir = getWhatsAppDir();
      await fs.promises.rm(path.join(waDir, "session"), { recursive: true, force: true }).catch(() => { });
      const statusPath = path.join(waDir, ".mcp-status.json");
      const unlinkedPayload = JSON.stringify({ state: "unlinked", qr_required: true, updated_at: new Date().toISOString() }, null, 2);
      try { await fs.promises.writeFile(statusPath, unlinkedPayload, "utf8"); } catch { }
      res.json({ ok: true, state: "unlinked", message: "WhatsApp session removed. Start the server to generate a new QR code." });
    } catch (error: any) { res.status(500).json({ error: error.message }); }
  });

  app.post("/api/mcp/whatsapp/start", async (_req, res) => {
    try { res.json(await mcpManager.start("whatsapp")); } catch (error: any) { res.status(500).json({ error: error.message }); }
  });

  app.post("/api/mcp/whatsapp/stop", async (_req, res) => {
    try {
      const output = await mcpManager.stop("whatsapp");
      const statusPath = path.join(getWhatsAppDir(), ".mcp-status.json");
      const stoppedPayload = JSON.stringify({ state: "stopped", qr_required: false, qr: "", updated_at: new Date().toISOString() }, null, 2);
      try { await fs.promises.writeFile(statusPath, stoppedPayload, "utf8"); } catch { }
      res.json(output);
    } catch (error: any) { res.status(500).json({ error: error.message }); }
  });

  app.post("/api/mcp/whatsapp/restart", async (_req, res) => {
    try { await mcpManager.stop("whatsapp"); res.json(await mcpManager.start("whatsapp")); } catch (error: any) { res.status(500).json({ error: error.message }); }
  });
}
