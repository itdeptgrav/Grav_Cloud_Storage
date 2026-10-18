// /api/admin/storage-tier — super-admin control of SSD → HDD tiering.
//   GET                                   worker status, tier totals, archive drive
//   POST { action: "transfer-now" }       move every active file on the SSD to the HDD now
//   POST { action: "move-file", fileId, tier: "cold" | "hot" }   move one file
//   POST { action: "cleanup-now" }        run the nightly cleanup now
// Requests are queued for the storage worker (scripts/storage-worker.mjs); the
// web process never copies bytes itself, so an upload is never slowed by a move.
import { ok, fail } from "@/lib/http";
import { requireAdmin } from "@/lib/auth/guards";
import { csrfGuard } from "@/lib/csrf";
import { recordAudit } from "@/lib/services/auditService";
import { ipOf } from "@/lib/apiLog";
import { enqueue, readStatus, tierTotals } from "@/lib/tiering";
import getStorageProvider from "@/lib/storage/provider";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const FILE_ID_RE = /^file_[A-Za-z0-9]{8,64}$/; // same shape as lib/services/fileService.js

export async function GET() {
  const { error } = await requireAdmin();
  if (error) return error;
  const [worker, totals, cold] = await Promise.all([readStatus(), tierTotals(), getStorageProvider().coldStatus()]);
  return ok({ worker, totals, cold });
}

export async function POST(request) {
  const csrf = csrfGuard(request);
  if (csrf) return csrf;
  const { user, error } = await requireAdmin();
  if (error) return error;
  const body = await request.json().catch(() => ({}));
  const { action } = body;

  if (action === "move-file") {
    if (typeof body.fileId !== "string" || !FILE_ID_RE.test(body.fileId)) return fail("VALIDATION_ERROR", "A valid fileId is required.");
    if (body.tier !== "cold" && body.tier !== "hot") return fail("VALIDATION_ERROR", "tier must be \"cold\" or \"hot\".");
  } else if (action !== "transfer-now" && action !== "cleanup-now") {
    return fail("VALIDATION_ERROR", "Unknown storage-tier action.");
  }
  if (action !== "cleanup-now" && !(await getStorageProvider().coldStatus()).online) {
    return fail("STORAGE_OFFLINE", "The archive drive is not connected, so nothing can be transferred right now.");
  }

  const id = await enqueue({ action, fileId: body.fileId, tier: body.tier, by: user.email });
  recordAudit({ user, action: `storage_tier.${action.replace("-", "_")}`, targetType: "system", details: { fileId: body.fileId, tier: body.tier, requestId: id }, ip: ipOf(request) });
  return ok({ queued: true, requestId: id });
}
