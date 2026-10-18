// lib/maintenance.js
// Safe, explicit maintenance operations, reused by the admin UI and the CLI
// scripts (no duplicated logic). Scheduling is external (cron / task) — there is
// deliberately NO always-on setInterval that dev reloads would duplicate.
import fs from "fs";
import path from "path";
import getStorageProvider from "@/lib/storage/provider";
import FileObject from "@/lib/db/models/FileObject";
import UploadSession from "@/lib/db/models/UploadSession";
import { connectDB } from "@/lib/db/mongoose";
import config from "@/lib/config";

/** Remove stale tmp/*.part left by crashes. Never touches a recent (active)
 *  upload — only .part files older than the threshold. */
export async function cleanTempFiles({ maxAgeHours } = {}) {
  const dir = getStorageProvider().dirs.TMP_DIR;
  const cutoff = Date.now() - (maxAgeHours ?? config.tmpMaxAgeHours) * 3600 * 1000;
  let removed = 0;
  let bytes = 0;
  let entries = [];
  try {
    entries = await fs.promises.readdir(dir);
  } catch {
    return { removed, bytes };
  }
  for (const name of entries) {
    if (!name.endsWith(".part")) continue;
    const p = path.join(dir, name);
    try {
      const s = await fs.promises.stat(p);
      if (s.mtimeMs < cutoff) {
        await fs.promises.unlink(p);
        removed++;
        bytes += s.size;
      }
    } catch {
      /* skip */
    }
  }
  return { removed, bytes };
}

/** Permanently purge trashed files older than TRASH_RETENTION_DAYS. Destructive
 *  but bounded to already-trashed items past retention. */
export async function purgeExpiredTrash({ retentionDays } = {}) {
  const cutoff = new Date(Date.now() - (retentionDays ?? config.trashRetentionDays) * 86400 * 1000);
  return purgeTrashed({ status: "trashed", trashedAt: { $lte: cutoff } });
}

/** Permanently purge EVERY trashed file now, ignoring the retention window — the
 *  admin's "Empty trash". Optionally one project. Destructive; bounded to items
 *  already in the trash. Active files are never touched. */
export async function emptyTrash({ projectId } = {}) {
  return purgeTrashed(projectId ? { status: "trashed", projectId } : { status: "trashed" });
}

/** Shared purge loop. `bytes` counts only bytes actually freed from the trash
 *  dir; a record whose bytes were already gone is purged too and counted in
 *  `alreadyGone`, so the report never claims space it did not free. */
async function purgeTrashed(filter) {
  await connectDB();
  const files = await FileObject.find(filter);
  const provider = getStorageProvider();
  let purged = 0;
  let bytes = 0;
  let alreadyGone = 0;
  let skippedOffline = 0;
  for (const f of files) {
    let present;
    try {
      present = await provider.statTrash(f.storageKey);
      await provider.removeFromTrash(f.storageKey);
    } catch (e) {
      // Its bytes may be on the unplugged archive drive: leave it trashed and
      // purge it on a later run, rather than orphaning bytes on that drive.
      if (e.code === "STORAGE_OFFLINE") { skippedOffline++; continue; }
      /* any other unlink failure: purge the record as before (stray sweep cleans up) */
    }
    f.status = "purged";
    await f.save();
    purged++;
    if (present) bytes += present.bytes; else alreadyGone++;
  }
  return { purged, bytes, alreadyGone, skippedOffline };
}

/**
 * Stray copies left by an operation that ran while the archive drive was
 * unplugged (a trash/purge that could not reach it): bytes in a data dir whose
 * record is trashed are moved to that tier's trash; bytes whose record is
 * purged are deleted. Files with NO record are left alone — an upload commits
 * its bytes a moment before its record, so "no record" is not proof of waste.
 */
export async function settleStrays() {
  await connectDB();
  const provider = getStorageProvider();
  const out = { trashedMoved: 0, purgedRemoved: 0, coldChecked: provider.coldOnline() };
  for (const tier of ["hot", "cold"]) {
    for (const kind of ["data", "trash"]) {
      const keys = await provider.listTierObjects(tier, kind);
      for (let i = 0; i < keys.length; i += 200) {
        const batch = keys.slice(i, i + 200).filter((k) => !k.endsWith(".moving"));
        const rows = await FileObject.find({ storageKey: { $in: batch } }).select("storageKey status").lean();
        for (const r of rows) {
          if (kind === "data" && r.status === "trashed") {
            if (await provider.moveToTrash(r.storageKey).catch(() => false)) out.trashedMoved++;
          } else if (r.status === "purged") {
            try {
              if (kind === "data") await provider.remove(r.storageKey); else await provider.removeFromTrash(r.storageKey);
              out.purgedRemoved++;
            } catch { /* offline or busy: next run */ }
          }
        }
      }
    }
  }
  return out;
}

/**
 * Chunked-upload housekeeping (safe to run any time, from the CLI or the admin
 * page, while uploads are in progress):
 *  1. Sessions idle past their expiry → temp file deleted, status "expired".
 *  2. Sessions stuck in "completing" (a finalize interrupted by a crash) →
 *     temp file deleted, status "failed".
 *  3. Orphaned temp files in tmp/chunked/ (no live session references them —
 *     e.g. a crash between creating the temp and saving the session) older than
 *     CHUNK_ORPHAN_MIN_AGE_MINUTES → deleted.
 * A live session's temp file is NEVER deleted, however old its mtime: liveness
 * comes from the session record, not from the file clock. Slot leases need no
 * work here — the server stops counting a lease once its expiry passes.
 */
export async function cleanChunkSessions({ orphanMinAgeMinutes } = {}) {
  await connectDB();
  const provider = getStorageProvider();
  const now = new Date();
  const purgeAt = new Date(Date.now() + config.chunkSessionRetentionDays * 86400000);
  const out = { expired: 0, interrupted: 0, orphansRemoved: 0, bytesFreed: 0 };

  const stale = await UploadSession.find({ status: "active", expiresAt: { $lte: now } });
  for (const s of stale) {
    const st = await provider.statChunkTemp(s.tmpObjId);
    await provider.removeChunkTemp(s.tmpObjId).catch(() => {});
    const r = await UploadSession.updateOne({ _id: s._id, status: "active" }, { $set: { status: "expired", purgeAt } });
    if (r.modifiedCount) {
      out.expired++;
      out.bytesFreed += st?.bytes || 0;
    }
  }

  const stuckBefore = new Date(Date.now() - config.chunkCompletingStaleMinutes * 60000);
  const stuck = await UploadSession.find({ status: "completing", completingAt: { $lte: stuckBefore } });
  for (const s of stuck) {
    const st = await provider.statChunkTemp(s.tmpObjId);
    await provider.removeChunkTemp(s.tmpObjId).catch(() => {});
    const r = await UploadSession.updateOne(
      { _id: s._id, status: "completing" },
      { $set: { status: "failed", failureCode: "UPLOAD_FINALIZE_INTERRUPTED", purgeAt } },
    );
    if (r.modifiedCount) {
      out.interrupted++;
      out.bytesFreed += st?.bytes || 0;
    }
  }

  const live = new Set(
    (await UploadSession.find({ status: { $in: ["active", "completing"] } }).select("tmpObjId").lean()).map((s) => s.tmpObjId),
  );
  const cutoff = Date.now() - (orphanMinAgeMinutes ?? config.chunkOrphanMinAgeMinutes) * 60000;
  for (const t of await provider.listChunkTemps()) {
    if (live.has(t.objId) || t.mtimeMs > cutoff) continue;
    if (await provider.removeChunkTemp(t.objId).catch(() => false)) {
      out.orphansRemoved++;
      out.bytesFreed += t.bytes;
    }
  }
  return out;
}
