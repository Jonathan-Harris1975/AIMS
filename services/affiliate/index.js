import express from "express";
import { readAffiliateStatus } from "./runtime.js";

const router = express.Router();

// All routes are inside the existing authenticated AIMS route registry.
// No affiliate database or link-generation endpoint is publicly exposed.
router.get("/status", async (_req, res) => {
  try {
    const status = await readAffiliateStatus();
    res.set("Cache-Control", "no-store").json({ ok: true, ...status });
  } catch {
    res.status(503).json({ ok: false, error: "affiliate_storage_unavailable", websiteReleaseEnabled: false });
  }
});

export default router;
