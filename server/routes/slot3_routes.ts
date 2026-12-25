import type { Express } from "express";
import {
  dbListAgentProposals,
  dbGetRecentAgentLearnings,
  dbListAgentSchedules
} from "../server_db";
import { manageSchedulesAction } from "../cron_scheduler";
import {
  listSlot3Jobs,
  approveAndApplyMeeraProposal,
  rejectMeeraProposal,
  rollbackMeeraProposal
} from "../slot3_engineer";
import { logCommand } from "../utils/logger";

export interface Slot3RoutesDeps {
  triggerAgentSchedule: (sched: any, manual?: boolean) => Promise<void>;
}

export function registerSlot3Routes(app: Express, deps: Slot3RoutesDeps): void {
  const { triggerAgentSchedule } = deps;

  app.get("/api/slot3/state", async (_req, res) => {
    try {
      const [proposals, learnings, schedules] = await Promise.all([
        dbListAgentProposals(20),
        dbGetRecentAgentLearnings(20),
        dbListAgentSchedules(25)
      ]);
      res.json({
        jobs: listSlot3Jobs(15),
        proposals,
        learnings,
        schedules
      });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || "Failed reading Slot 3 state." });
    }
  });

  app.post("/api/slot3/schedules/:id/toggle", async (req, res) => {
    try {
      const id = String(req.params.id || "");
      const list = await dbListAgentSchedules(50);
      const item = list.find((s) => s.id === id);
      if (!item) return res.status(404).json({ ok: false, error: "Schedule not found." });
      res.json(await manageSchedulesAction({ action: item.enabled ? "pause" : "resume", id }));
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message || "Toggle failed." });
    }
  });

  app.post("/api/slot3/schedules/:id/run", async (req, res) => {
    try {
      const result = await manageSchedulesAction(
        { action: "run_now", id: String(req.params.id || "") },
        (sched) => triggerAgentSchedule(sched, true)
      );
      if (!result.ok) return res.status(400).json(result);
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message || "Run failed." });
    }
  });

  app.delete("/api/slot3/schedules/:id", async (req, res) => {
    try {
      const result = await manageSchedulesAction({ action: "delete", id: String(req.params.id || "") });
      if (!result.ok) return res.status(404).json(result);
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message || "Delete failed." });
    }
  });

  app.post("/api/slot3/proposals/:id/approve", async (req, res) => {
    try {
      const appRoot = process.env.MEERA_APP_ROOT || process.cwd();
      const result = await approveAndApplyMeeraProposal(String(req.params.id || ""), appRoot);
      if (!result.ok) return res.status(400).json(result);
      logCommand(`SLOT3_PROPOSAL_APPLIED id=${req.params.id} commit=${result.commitHash || "none"}`);
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message || "Approval execution failed." });
    }
  });

  app.post("/api/slot3/proposals/:id/reject", async (req, res) => {
    try {
      const result = await rejectMeeraProposal(String(req.params.id || ""));
      if (!result.ok) return res.status(400).json(result);
      logCommand(`SLOT3_PROPOSAL_REJECTED id=${req.params.id}`);
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message || "Reject failed." });
    }
  });

  app.post("/api/slot3/proposals/:id/rollback", async (req, res) => {
    try {
      const appRoot = process.env.MEERA_APP_ROOT || process.cwd();
      const reason = String((req.body as any)?.reason || "Manual rollback requested.").trim();
      const result = await rollbackMeeraProposal(String(req.params.id || ""), appRoot, reason);
      if (!result.ok) return res.status(400).json(result);
      logCommand(`SLOT3_PROPOSAL_ROLLED_BACK id=${req.params.id} revert=${result.revertCommitHash || "none"}`);
      res.json(result);
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message || "Rollback failed." });
    }
  });
}
