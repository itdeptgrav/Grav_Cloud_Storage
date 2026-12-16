// lib/tiering.js
// Hot → cold storage tiering. Uploads always land on the SSD (STORAGE_ROOT);
// files not opened for TIER_AFTER_HOURS (default 30 days) are moved to the
// archive HDD, and a file opened since is brought back (bringHome) — what is
// in use stays fast, what is forgotten goes to the big drive (16 Dec 2026;
// it was "older than 24 h" regardless of use). Moves to and from the archive
// (COLD_STORAGE_ROOT) are made by the storage worker (scripts/storage-worker.mjs), one
// file at a time, and only while no upload is in progress — so uploads keep the
// disk and the CPU. Every move is verified by SHA-256 before the SSD copy is
// deleted (lib/storage/localProvider.js moveObject).
//
// The web app never moves bytes itself: an admin's "Transfer now" or "Move this
// file" is written to a small request queue that the worker picks up within
// seconds, and the worker publishes its state in a status file the dashboard
// reads. Both live next to the storage dirs, outside the repository.
import fs from "fs";
import path from "path";
import crypto from "crypto";
import getStorageProvider from "@/lib/storage/provider";
import FileObject from "@/lib/db/models/FileObject";
import UploadSession from "@/lib/db/models/UploadSession";
import { connectDB } from "@/lib/db/mongoose";
import config from "@/lib/config";
import { volumeStats } from "@/lib/disk";

const WORKER_DIR = () => path.join(getStorageProvider().dirs.BASE_DIR, "worker");
const QUEUE_DIR = () => path.join(WORKER_DIR(), "requests");
const STATUS_FILE = () => path.join(WORKER_DIR(), "status.json");

// ── Request queue (web → worker) ─────────────────────────────────────────────
const ACTIONS = new Set(["transfer-now", "move-file", "cleanup-now"]);

/** Queue a request for the worker. Returns its id. */
export async function enqueue(request) {
  if (!ACTIONS.has(request?.action)) throw Object.assign(new Error("Unknown tier action."), { code: "VALIDATION_ERROR" });
  await fs.promises.mkdir(QUEUE_DIR(), { recursive: true });
  const id = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const tmp = path.join(QUEUE_DIR(), `${id}.tmp`);
  await fs.promises.writeFile(tmp, JSON.stringify({ ...request, id, at: new Date().toISOString() }));
  await fs.promises.rename(tmp, path.join(QUEUE_DIR(), `${id}.json`)); // the worker never sees half a file
  return id;
}

/** Take every queued request (oldest first), removing each as it is read. */
export async function takeQueued() {
  let names = [];
  try { names = (await fs.promises.readdir(QUEUE_DIR())).filter((n) => n.endsWith(".json")).sort(); } catch { return []; }
  const out = [];
  for (const n of names) {
    const full = path.join(QUEUE_DIR(), n);
    try { out.push(JSON.parse(await fs.promises.readFile(full, "utf8"))); } catch { /* unreadable: dropped */ }
    await fs.promises.unlink(full).catch(() => {});
  }
  return out;
}

export async function queueLength() {
  try { return (await fs.promises.readdir(QUEUE_DIR())).filter((n) => n.endsWith(".json")).length; } catch { return 0; }
}

// ── Worker status (worker → web) ─────────────────────────────────────────────
export async function writeStatus(status) {
  await fs.promises.mkdir(WORKER_DIR(), { recursive: true });
  const tmp = `${STATUS_FILE()}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify({ ...status, heartbeatAt: new Date().toISOString() }));
  await fs.promises.rename(tmp, STATUS_FILE());
}

/** The worker's last published state, plus whether it is alive (heartbeat < 2 min). */
export async function readStatus() {
  try {
    const s = JSON.parse(await fs.promises.readFile(STATUS_FILE(), "utf8"));
    return { ...s, alive: Date.now() - Date.parse(s.heartbeatAt) < 120000, queued: await queueLength() };
  } catch {
    return { alive: false, state: "not running", queued: await queueLength() };
  }
}

// ── Upload activity (the mover yields to it) ─────────────────────────────────
/**
 * Is anything being uploaded right now? A chunked session that accepted data in
 * the last minute, or a plain upload's temp file written in the last 20 s.
 */
export async function uploadsActive() {
  await connectDB();
  const recent = new Date(Date.now() - 60000);
  if (await UploadSession.exists({ status: { $in: ["active", "completing"] }, updatedAt: { $gte: recent } })) return true;
  const tmp = getStorageProvider().dirs.TMP_DIR;
  try {
    for (const n of await fs.promises.readdir(tmp)) {
      if (!n.endsWith(".part")) continue;
      const st = await fs.promises.stat(path.join(tmp, n)).catch(() => null);
      if (st && Date.now() - st.mtimeMs < 20000) return true;
    }
  } catch { /* no tmp dir yet */ }
  return false;
}

// ── Moves ────────────────────────────────────────────────────────────────────
/** Move one file record's bytes to `tier` and record it. */
export async function moveFile(file, tier) {
  const provider = getStorageProvider();
  const r = await provider.moveObject(file.storageKey, tier, { expectedSha256: file.checksumSha256 || undefined });
  if (r.moved || r.alreadyThere) {
    // Only an ACTIVE record changes tier; if it was trashed meanwhile the
    // provider already dropped the copy (raced) and nothing is recorded.
    await FileObject.updateOne({ _id: file._id, status: "active" }, { $set: { tier, tierMovedAt: new Date() } });
  }
  return r;
}

/**
 * One mover pass: active files on the SSD older than TIER_AFTER_HOURS (or all
 * of them with `all`), oldest first, until the batch is done, an upload starts,
 * or the archive drive would drop below COLD_MIN_FREE_BYTES.
 */
export async function runMover({ all = false, maxFiles = 200, onProgress } = {}) {
  await connectDB();
  const provider = getStorageProvider();
  const out = { moved: 0, bytes: 0, skipped: 0, errors: 0, stoppedBy: "" };
  const cold = await provider.coldStatus();
  if (!cold.configured) return { ...out, stoppedBy: "no archive drive configured" };
  if (!cold.online) return { ...out, stoppedBy: "archive drive offline" };

  const filter = all ? { status: "active", tier: { $ne: "cold" } } : dueFilter();
  const files = await FileObject.find(filter).sort({ createdAt: 1 }).limit(maxFiles);

  let free = cold.free;
  for (const f of files) {
    if (await uploadsActive()) { out.stoppedBy = "upload in progress"; break; }
    if (free - (f.sizeBytes || 0) < config.coldMinFreeBytes) { out.stoppedBy = "archive drive nearly full"; break; }
    onProgress?.({ fileId: f.fileId, name: f.originalName, bytes: f.sizeBytes });
    try {
      const r = await moveFile(f, "cold");
      if (r.moved) { out.moved++; out.bytes += r.bytes; free -= r.bytes; } else out.skipped++;
    } catch (e) {
      out.errors++;
      out.lastError = `${f.fileId}: ${e.code || e.message}`;
      if (e.code === "STORAGE_OFFLINE") { out.stoppedBy = "archive drive offline"; break; }
    }
  }
  if (!all && !out.stoppedBy) await enforceBudget(out, free, { maxFiles, onProgress });
  return out;
}

const hotBytes = async () =>
  (await FileObject.aggregate([
    { $match: { status: "active", tier: { $ne: "cold" } } },
    { $group: { _id: null, b: { $sum: "$sizeBytes" } } },
  ]))[0]?.b || 0;

/**
 * Keep the SSD under HOT_BUDGET_BYTES: while it is over, archive the file whose
 * last use (opened, else uploaded) is oldest. Runs after the regular pass.
 */
async function enforceBudget(out, free, { maxFiles, onProgress }) {
  const budget = config.hotBudgetBytes;
  if (!budget) return;
  let used = await hotBytes();
  if (used <= budget) return;
  const files = await FileObject.aggregate([
    { $match: { status: "active", tier: { $ne: "cold" } } },
    { $addFields: { lastUse: { $max: [{ $ifNull: ["$lastAccessAt", "$createdAt"] }, "$createdAt"] } } },
    { $sort: { lastUse: 1 } },
    { $limit: maxFiles },
  ]);
  for (const f of files) {
    if (used <= budget) break;
    if (await uploadsActive()) { out.stoppedBy = "upload in progress"; break; }
    if (free - (f.sizeBytes || 0) < config.coldMinFreeBytes) { out.stoppedBy = "archive drive nearly full"; break; }
    onProgress?.({ fileId: f.fileId, name: f.originalName, bytes: f.sizeBytes });
    try {
      const r = await moveFile(f, "cold");
      if (r.moved || r.alreadyThere) used -= f.sizeBytes || 0;
      if (r.moved) { out.moved++; out.bytes += r.bytes; out.overBudget = (out.overBudget || 0) + 1; free -= r.bytes; } else out.skipped++;
    } catch (e) {
      out.errors++;
      out.lastError = `${f.fileId}: ${e.code || e.message}`;
      if (e.code === "STORAGE_OFFLINE") { out.stoppedBy = "archive drive offline"; break; }
    }
  }
}

/** Bytes and file counts of ACTIVE files per tier (from the records). */
export async function tierTotals() {
  await connectDB();
  const rows = await FileObject.aggregate([
    { $match: { status: "active" } },
    { $group: { _id: { $ifNull: ["$tier", "hot"] }, bytes: { $sum: "$sizeBytes" }, count: { $sum: 1 } } },
  ]);
  const out = { hot: { bytes: 0, count: 0 }, cold: { bytes: 0, count: 0 } };
  for (const r of rows) out[r._id === "cold" ? "cold" : "hot"] = { bytes: r.bytes, count: r.count };
  out.hot.dueCount = await FileObject.countDocuments(dueFilter());
  out.hot.budgetBytes = config.hotBudgetBytes;
  return out;
}

// ── Use-based tiering (16 Dec 2026) ──────────────────────────────────────────
const cutoffDate = () => new Date(Date.now() - config.tierAfterHours * 3600000);
const DAY = 86400000;

/** SSD files due for the archive: uploaded AND last opened before the cutoff. */
function dueFilter() {
  const cutoff = cutoffDate();
  return {
    status: "active",
    tier: { $ne: "cold" },
    createdAt: { $lte: cutoff },
    $or: [{ lastAccessAt: null }, { lastAccessAt: { $lte: cutoff } }],
  };
}

/**
 * Record that a file was opened. At most one write per file per day (the
 * filter does the throttling, so concurrent range requests of one video cost
 * one write at most), never awaited by the response, never throws.
 */
export function noteAccess(file) {
  if (!file?._id) return;
  const now = Date.now();
  if (file.lastAccessAt && now - new Date(file.lastAccessAt).getTime() < DAY) return;
  FileObject.updateOne(
    { _id: file._id, $or: [{ lastAccessAt: null }, { lastAccessAt: { $lt: new Date(now - DAY) } }] },
    { $set: { lastAccessAt: new Date(now) } },
  ).catch(() => {});
}

/**
 * Bring files opened since the cutoff back from the archive, most recently
 * opened first, one at a time through the same SHA-256-verified moveFile,
 * pausing for uploads, and only while the SSD keeps HOT_MIN_FREE_BYTES free.
 */
export async function bringHome({ maxFiles = 200, onProgress } = {}) {
  await connectDB();
  const out = { moved: 0, bytes: 0, errors: 0, stoppedBy: "" };
  const provider = getStorageProvider();
  const cold = await provider.coldStatus();
  if (!cold.configured) return out;
  if (!cold.online) return { ...out, stoppedBy: "archive drive offline" };
  const files = await FileObject.find({ status: "active", tier: "cold", lastAccessAt: { $gt: cutoffDate() } })
    .sort({ lastAccessAt: -1 }).limit(maxFiles);
  let used = config.hotBudgetBytes ? await hotBytes() : 0;
  for (const f of files) {
    if (await uploadsActive()) { out.stoppedBy = "upload in progress"; break; }
    if (config.hotBudgetBytes && used + (f.sizeBytes || 0) > config.hotBudgetBytes) { out.stoppedBy = "SSD budget (HOT_BUDGET_BYTES) full"; break; }
    const vol = await volumeStats();
    if (vol.ok && vol.free - (f.sizeBytes || 0) < config.hotMinFreeBytes) { out.stoppedBy = "SSD free space below HOT_MIN_FREE_BYTES"; break; }
    onProgress?.({ fileId: f.fileId, name: f.originalName, bytes: f.sizeBytes, to: "hot" });
    try {
      const r = await moveFile(f, "hot");
      if (r.moved) { out.moved++; out.bytes += r.bytes || 0; used += f.sizeBytes || 0; }
    } catch (e) {
      out.errors++;
      out.lastError = `${f.fileId}: ${e.code || e.message}`;
      if (e.code === "STORAGE_OFFLINE") { out.stoppedBy = "archive drive offline"; break; }
    }
  }
  return out;
}
