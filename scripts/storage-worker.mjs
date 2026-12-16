// scripts/storage-worker.mjs
// The storage worker: a separate, LOW-PRIORITY process that keeps the SSD free.
//   - every MOVER_INTERVAL_MINUTES: move files nobody has opened for
//     TIER_AFTER_HOURS from the SSD (STORAGE_ROOT) to the archive HDD
//     (COLD_STORAGE_ROOT), then bring files opened since back to the SSD
//   - once a day at CLEANUP_HOUR: purge trash past TRASH_RETENTION_DAYS, remove
//     stale temp files and idle chunked uploads, settle stray copies
//   - within seconds: requests queued from the dashboard ("Transfer now",
//     "Move this file", "Run cleanup now")
// It pauses whenever an upload is in progress and runs at the lowest OS
// priority, so the web process — which receives the uploads — always wins the
// CPU and the disk. Run by PM2 as a companion of cloud-storage:
//   node --import ./scripts/worker-register.mjs scripts/storage-worker.mjs
import os from "node:os";

const { default: getStorageProvider } = await import("@/lib/storage/provider");
const { runMover, bringHome, moveFile, takeQueued, writeStatus } = await import("@/lib/tiering");
const { purgeExpiredTrash, cleanTempFiles, cleanChunkSessions, settleStrays } = await import("@/lib/maintenance");
const { default: FileObject } = await import("@/lib/db/models/FileObject");
const { default: config } = await import("@/lib/config");
const { connectDB } = await import("@/lib/db/mongoose");

try { os.setPriority(os.constants.priority.PRIORITY_LOW); } catch { /* best effort */ }

const provider = getStorageProvider();
const TICK_MS = 10000;
const status = {
  pid: process.pid,
  startedAt: new Date().toISOString(),
  state: "starting",
  current: null,
  settings: { tierAfterHours: config.tierAfterHours, moverIntervalMinutes: config.moverIntervalMinutes, trashRetentionDays: config.trashRetentionDays, cleanupHour: config.cleanupHour },
  cold: null,
  lastMover: null,
  lastCleanup: null,
  lastRequest: null,
  nextMoverAt: null,
};
const log = (...a) => console.log(new Date().toISOString(), ...a);
const publish = () => writeStatus(status).catch((e) => log("status write failed:", e.message));

async function mover(all) {
  status.state = "moving";
  await publish();
  const started = Date.now();
  const r = await runMover({ all, onProgress: (c) => { status.current = c; publish(); } });
  status.current = null;
  status.lastMover = { ...r, all, at: new Date().toISOString(), ms: Date.now() - started };
  if (r.moved || r.errors || all) log(`mover${all ? " (all)" : ""}: moved ${r.moved} file(s), ${(r.bytes / 1048576).toFixed(1)} MB, ${r.errors} error(s)${r.stoppedBy ? `, stopped: ${r.stoppedBy}` : ""}`);
  // Files opened since they went to the archive come back to the SSD.
  if (!all) {
    const h = await bringHome({ onProgress: (c) => { status.current = c; publish(); } });
    status.current = null;
    status.lastBringHome = { ...h, at: new Date().toISOString() };
    if (h.moved || h.errors) log(`back to SSD (opened recently): moved ${h.moved} file(s), ${(h.bytes / 1048576).toFixed(1)} MB, ${h.errors} error(s)${h.stoppedBy ? `, stopped: ${h.stoppedBy}` : ""}`);
  }
  return r;
}

async function cleanup() {
  status.state = "cleanup";
  await publish();
  const r = {};
  for (const [name, fn] of [["trash", purgeExpiredTrash], ["temp", cleanTempFiles], ["chunks", cleanChunkSessions], ["strays", settleStrays]]) {
    try { r[name] = await fn(); } catch (e) { r[name] = { error: e.code || e.message }; }
  }
  status.lastCleanup = { ...r, at: new Date().toISOString() };
  log("cleanup:", JSON.stringify(r));
  return r;
}

async function handle(req) {
  status.lastRequest = { action: req.action, fileId: req.fileId, by: req.by, at: new Date().toISOString() };
  if (req.action === "transfer-now") return mover(true);
  if (req.action === "cleanup-now") return cleanup();
  if (req.action === "move-file") {
    const f = await FileObject.findOne({ fileId: req.fileId, status: "active" });
    if (!f) return { error: "file not found or not active" };
    status.state = "moving";
    status.current = { fileId: f.fileId, name: f.originalName, bytes: f.sizeBytes, to: req.tier };
    await publish();
    try { return await moveFile(f, req.tier === "hot" ? "hot" : "cold"); }
    catch (e) { return { error: e.code || e.message }; }
    finally { status.current = null; }
  }
  return { error: "unknown action" };
}

await connectDB();
let nextMover = Date.now() + 30000; // first pass shortly after start
let lastCleanupDay = "";
log(`storage worker up (pid ${process.pid}); archive: ${config.coldStorageRoot || "not configured"}`);

for (;;) {
  try {
    // Adopt the archive drive when it is (re)connected; never creates its root.
    status.cold = { ...(await provider.initCold()), ...(await provider.coldStatus()) };

    for (const req of await takeQueued()) {
      const r = await handle(req);
      status.lastRequest.result = r;
      log(`request ${req.action}${req.fileId ? ` ${req.fileId}` : ""}:`, JSON.stringify(r));
    }

    if (Date.now() >= nextMover) {
      await mover(false);
      nextMover = Date.now() + config.moverIntervalMinutes * 60000;
    }
    status.nextMoverAt = new Date(nextMover).toISOString();

    const now = new Date();
    const day = now.toDateString();
    if (now.getHours() === config.cleanupHour && day !== lastCleanupDay) {
      lastCleanupDay = day;
      await cleanup();
    }
    status.state = "idle";
  } catch (e) {
    status.state = "error";
    status.lastError = { message: e.code || e.message, at: new Date().toISOString() };
    log("worker loop error:", e.code || e.message);
  }
  await publish();
  await new Promise((r) => setTimeout(r, TICK_MS));
}
