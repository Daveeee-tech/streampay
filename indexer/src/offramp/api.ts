import type express from "express";
import type { OfframpStore } from "./store.js";

/** Registers operator view and audit export endpoints for off-ramp reconciliation. */
export function registerOfframpRoutes(app: express.Application, store: OfframpStore): void {
  app.get("/api/offramp/breaks", (req, res) => {
    const minAgeRaw = req.query.min_age_ms;
    const minAgeMs = typeof minAgeRaw === "string" && /^\d+$/.test(minAgeRaw) ? Number(minAgeRaw) : undefined;
    const breaks = store.listBreaks({
      anchor: typeof req.query.anchor === "string" ? req.query.anchor : undefined,
      asset: typeof req.query.asset === "string" ? req.query.asset : undefined,
      type: typeof req.query.type === "string" ? req.query.type : undefined,
      severity: typeof req.query.severity === "string" ? req.query.severity : undefined,
      minAgeMs,
    });
    res.json({ count: breaks.length, breaks });
  });

  app.get("/api/offramp/records", (_req, res) => {
    const records = store.listAuditRecords();
    res.json({ count: records.length, records });
  });

  app.get("/api/offramp/records/:id", (req, res) => {
    const id = String(req.params.id ?? "");
    const record = store.listAuditRecords().find((r) => r.reconciliationId === id || r.offrampId === id);
    if (!record) {
      res.status(404).json({ error: "Off-ramp reconciliation record not found" });
      return;
    }
    res.json(record);
  });

  app.post("/api/offramp/reconcile", (_req, res) => {
    const result = store.reconcile();
    res.json({
      recordCount: result.records.length,
      breakCount: result.breaks.length,
      breaks: result.breaks,
    });
  });

  app.get("/api/offramp/audit/export", (req, res) => {
    const format = req.query.format === "csv" ? "csv" : "json";
    const exported = store.exportAudit(format);
    res.setHeader("X-StreamPay-Content-Hash", exported.contentHash);
    if (format === "csv") {
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.send(exported.payload);
      return;
    }
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.send(exported.payload);
  });
}
