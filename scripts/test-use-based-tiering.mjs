// scripts/test-use-based-tiering.mjs
// Use-based tiering (16 Dec 2026): a file goes to the archive only when nobody
// has opened it for TIER_AFTER_HOURS, and a file opened since comes back to the
// SSD. Uses throwaway temp folders for both tiers and a throwaway database it
// drops at the end, so it can never touch real storage or records:
//   node scripts/test-use-based-tiering.mjs
// TEST_MONGODB_URI overrides the database; its name must contain "selftest".
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { register } from "node:module";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "grav-usetier-"));
process.env.STORAGE_ROOT = path.join(SANDBOX, "ssd", "data");
process.env.COLD_STORAGE_ROOT = path.join(SANDBOX, "hdd", "GravStorage");
process.env.TIER_AFTER_HOURS = "1";
process.env.MIN_FREE_DISK_BYTES = "0";
process.env.HOT_MIN_FREE_BYTES = "0";
process.env.HOT_BUDGET_BYTES = "0";   // sections 1-4 without a budget; section 5 sets one
process.env.MONGODB_URI = process.env.TEST_MONGODB_URI || `mongodb://127.0.0.1:27017/grav_storage_selftest_${Date.now()}`;
if (!/selftest/.test(process.env.MONGODB_URI)) { console.error("refusing: the test database name must contain 'selftest'"); process.exit(2); }
register("./alias-hooks.mjs", import.meta.url);
// lib/fileHttp.js → lib/http.js imports "next/server", which only Next's own
// bundler resolves without the extension; plain Node needs "next/server.js".
register("data:text/javascript," + encodeURIComponent(
  "export async function resolve(s, c, next) { return next(s === 'next/server' ? 'next/server.js' : s, c); }"));

const { default: p } = await import("@/lib/storage/localProvider");
const { connectDB } = await import("@/lib/db/mongoose");
const { default: mongoose } = await import("mongoose");
const { default: FileObject } = await import("@/lib/db/models/FileObject");
const { default: config } = await import("@/lib/config");
const { runMover, bringHome, noteAccess, tierTotals } = await import("@/lib/tiering");
const { serveFile } = await import("@/lib/fileHttp");

let pass = 0, failN = 0;
const check = (name, cond, extra = "") => { if (cond) { pass++; console.log(`  ok   ${name}`); } else { failN++; console.log(`  FAIL ${name} ${extra}`); } };
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const ago = (min) => new Date(Date.now() - min * 60000);
const settle = () => new Promise((r) => setTimeout(r, 300));   // noteAccess is fire-and-forget
const projectId = new mongoose.Types.ObjectId();

async function addFile(bytes, name, { createdAt, lastAccessAt = null }) {
  const h = p.beginWrite();
  await new Promise((res, rej) => { h.stream.on("finish", res); h.stream.on("error", rej); h.stream.end(bytes); });
  const { storageKey } = await p.commit(h, { projectId: String(projectId) });
  const f = await FileObject.create({
    fileId: crypto.randomBytes(8).toString("hex"), projectId, originalName: name, storageKey,
    sizeBytes: bytes.length, checksumSha256: sha(bytes), mimeType: "image/png", status: "active", lastAccessAt,
  });
  await FileObject.collection.updateOne({ _id: f._id }, { $set: { createdAt } });   // timestamps:true would overwrite it
  return FileObject.findById(f._id);
}
const tierOf = async (f) => (await p.stat(f.storageKey))?.tier;
const fresh = (f) => FileObject.findById(f._id);
async function download(f) {
  const { response } = await serveFile(await fresh(f), new Request("http://test.local/file"), {});
  return Buffer.from(await response.arrayBuffer());
}

try {
  await connectDB();
  await p.ensureStorage();
  fs.mkdirSync(process.env.COLD_STORAGE_ROOT, { recursive: true });
  check("archive adopted", (await p.initCold()).online === true);
  check("TIER_AFTER_HOURS read as 1 h for the test", config.tierAfterHours === 1);

  const bOld = crypto.randomBytes(250000), bUsed = crypto.randomBytes(180000), bNew = crypto.randomBytes(120000);
  const old = await addFile(bOld, "left-years-ago.pdf", { createdAt: ago(180) });
  const used = await addFile(bUsed, "aadhaar.jpg", { createdAt: ago(180), lastAccessAt: ago(10) });
  const fresh1 = await addFile(bNew, "just-uploaded.png", { createdAt: ago(5) });

  console.log("\n1. the mover sends only what nobody has opened");
  check("due count is 1 (the unopened old file)", (await tierTotals()).hot.dueCount === 1);
  const m = await runMover({});
  check("mover moved exactly one file", m.moved === 1, JSON.stringify(m));
  check("the old, never-opened file is on the HDD", (await tierOf(old)) === "cold" && (await fresh(old)).tier === "cold");
  check("the old file opened 10 min ago stays on the SSD", (await tierOf(used)) === "hot");
  check("a new upload stays on the SSD", (await tierOf(fresh1)) === "hot");

  console.log("\n2. opening a file records it, at most once a day");
  const before = (await fresh(fresh1)).lastAccessAt;
  check("a new upload starts with no lastAccessAt", before === null);
  const got = await download(fresh1);
  await settle();
  check("download returns the bytes", sha(got) === sha(bNew));
  const first = (await fresh(fresh1)).lastAccessAt;
  check("the download recorded lastAccessAt", first instanceof Date && Date.now() - first.getTime() < 60000);
  await download(fresh1);
  noteAccess(await fresh(fresh1));
  await settle();
  check("opening it again the same day writes nothing", (await fresh(fresh1)).lastAccessAt.getTime() === first.getTime());
  await FileObject.updateOne({ _id: used._id }, { $set: { lastAccessAt: ago(25 * 60) } });
  noteAccess({ _id: used._id, lastAccessAt: ago(25 * 60) });
  await settle();
  check("a record older than a day is refreshed", Date.now() - (await fresh(used)).lastAccessAt.getTime() < 60000);

  console.log("\n3. opening an archived file brings it back");
  const fromHdd = await download(old);
  await settle();
  check("an archived file downloads intact from the HDD", sha(fromHdd) === sha(bOld));
  check("...and is now recorded as opened", Date.now() - (await fresh(old)).lastAccessAt.getTime() < 60000);
  check("the mover does not touch it meanwhile", (await runMover({})).moved === 0);
  const h = await bringHome({});
  check("bringHome moved it back", h.moved === 1 && h.errors === 0, JSON.stringify(h));
  check("it is on the SSD, recorded hot", (await tierOf(old)) === "hot" && (await fresh(old)).tier === "hot");
  check("its bytes are identical", sha(await download(old)) === sha(bOld));
  check("a second bringHome has nothing to do", (await bringHome({})).moved === 0);

  console.log("\n4. the guards");
  await FileObject.updateOne({ _id: old._id }, { $set: { lastAccessAt: ago(120) } });
  check("once unopened past the cutoff, the mover archives it again", (await runMover({})).moved === 1 && (await tierOf(old)) === "cold");
  await FileObject.updateOne({ _id: old._id }, { $set: { lastAccessAt: new Date() } });
  config.hotMinFreeBytes = Number.MAX_SAFE_INTEGER;
  const full = await bringHome({});
  check("no bring-back when the SSD would drop below HOT_MIN_FREE_BYTES", full.moved === 0 && /HOT_MIN_FREE_BYTES/.test(full.stoppedBy), JSON.stringify(full));
  check("...and the file is untouched on the HDD", (await tierOf(old)) === "cold");
  config.hotMinFreeBytes = 0;
  const marker = p.coldDirs.MARKER;
  fs.renameSync(marker, marker + ".away");
  await new Promise((r) => setTimeout(r, 3100));
  check("archive unplugged: bringHome stops cleanly", (await bringHome({})).stoppedBy === "archive drive offline");
  fs.renameSync(marker + ".away", marker);
  await new Promise((r) => setTimeout(r, 3100));
  check("plugged back: it comes home", (await bringHome({})).moved === 1 && (await tierOf(old)) === "hot");
  check("'Transfer now' (all) still moves everything on the SSD", (await runMover({ all: true })).moved === 3);

  console.log("\n5. the SSD budget (HOT_BUDGET_BYTES)");
  const KB300 = () => crypto.randomBytes(300000);
  const a = await addFile(KB300(), "opened-a-minute-ago.pdf", { createdAt: ago(20), lastAccessAt: ago(1) });
  const b = await addFile(KB300(), "uploaded-15-min-ago-never-opened.pdf", { createdAt: ago(15) });
  const c = await addFile(KB300(), "uploaded-2-min-ago.pdf", { createdAt: ago(2) });
  config.hotBudgetBytes = 700000;   // 900 KB on the SSD, budget 700 KB
  const ob = await runMover({});
  check("over budget: exactly one file archived early", ob.moved === 1 && ob.overBudget === 1, JSON.stringify(ob));
  check("...the one unused longest, though inside the 1 h rule", (await tierOf(b)) === "cold");
  check("...the recently used and the newest stay on the SSD", (await tierOf(a)) === "hot" && (await tierOf(c)) === "hot");
  check("under budget: the next pass moves nothing", (await runMover({})).moved === 0);
  await FileObject.updateMany({ tier: "cold" }, { $set: { lastAccessAt: new Date() } });
  const nb = await bringHome({});
  check("bring-back stops at the budget", nb.moved === 0 && /HOT_BUDGET_BYTES/.test(nb.stoppedBy), JSON.stringify(nb));
  config.hotBudgetBytes = 1150000;  // room for 250 KB more, not for two files
  const one = await bringHome({});
  check("bring-back fills only up to the budget", one.moved >= 1 && (await tierTotals()).hot.bytes <= 1150000, JSON.stringify(one));
  config.hotBudgetBytes = 0;
  check("budget 0 = no budget: everything opened comes home", (await bringHome({})).stoppedBy === "");
} catch (e) {
  failN++;
  console.log("  FAIL unexpected:", e.stack || e.message);
} finally {
  try { if (/selftest/.test(mongoose.connection.db?.databaseName || "")) await mongoose.connection.db.dropDatabase(); } catch (e) { console.log("could not drop the test database:", e.message); }
  await mongoose.disconnect().catch(() => {});
  fs.rmSync(SANDBOX, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${failN} failed`);
process.exit(failN ? 1 : 0);
