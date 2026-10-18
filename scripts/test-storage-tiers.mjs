// scripts/test-storage-tiers.mjs
// Filesystem tests for SSD → HDD tiering in lib/storage/localProvider.js. Uses
// throwaway temp folders only (no database, no real storage):
//   node scripts/test-storage-tiers.mjs
// It sets STORAGE_ROOT / COLD_STORAGE_ROOT itself, so it can never touch the
// configured storage, whatever .env says.
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { register } from "node:module";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "grav-tiers-"));
process.env.STORAGE_ROOT = path.join(SANDBOX, "ssd", "data");
// TIER_TEST_COLD_PARENT=<dir on the real HDD> runs the "HDD" half on that disk
// (inside a throwaway subfolder), to prove the move on its file system.
const COLD_SANDBOX = process.env.TIER_TEST_COLD_PARENT ? fs.mkdtempSync(path.join(process.env.TIER_TEST_COLD_PARENT, ".tier-selftest-")) : path.join(SANDBOX, "hdd");
process.env.COLD_STORAGE_ROOT = path.join(COLD_SANDBOX, "GravStorage");
register("./alias-hooks.mjs", import.meta.url);
const { default: p } = await import("@/lib/storage/localProvider");

let pass = 0, failN = 0;
const check = (name, cond, extra = "") => { if (cond) { pass++; console.log(`  ok   ${name}`); } else { failN++; console.log(`  FAIL ${name} ${extra}`); } };
const rejects = async (fn, code) => { try { await fn(); return false; } catch (e) { return e.code === code; } };
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const readAll = (s) => new Promise((res, rej) => { const c = []; s.on("data", (d) => c.push(d)); s.on("end", () => res(Buffer.concat(c))); s.on("error", rej); });
const waitColdCache = () => new Promise((r) => setTimeout(r, 3100)); // coldOnline() caches 3 s

async function put(bytes) {
  const h = p.beginWrite();
  await new Promise((res, rej) => { h.stream.on("finish", res); h.stream.on("error", rej); h.stream.end(bytes); });
  return p.commit(h, { projectId: "6ab5046c8257b7a28f7a9980" });
}

try {
  await p.ensureStorage();
  const body = crypto.randomBytes(3 * 1048576 + 17);
  const { storageKey: key } = await put(body);

  console.log("\n1. hot only, archive folder not created yet");
  check("stat finds it on the SSD", (await p.stat(key))?.tier === "hot");
  check("a missing key while the archive is offline is STORAGE_OFFLINE, not 'missing'", await rejects(() => p.stat(key + "x"), "STORAGE_OFFLINE"));
  check("initCold refuses to create a missing root", (await p.initCold()).online === false && !fs.existsSync(process.env.COLD_STORAGE_ROOT));

  console.log("\n2. adopt the archive and move to it");
  fs.mkdirSync(process.env.COLD_STORAGE_ROOT, { recursive: true });
  check("initCold adopts an existing folder", (await p.initCold()).online === true);
  const bad = await rejects(() => p.moveObject(key, "cold", { expectedSha256: "0".repeat(64) }), "INTEGRITY_ERROR");
  check("a checksum mismatch refuses the move", bad);
  check("...and leaves the SSD copy and no partial file", (await p.stat(key))?.tier === "hot" && !fs.existsSync(path.join(p.coldDirs.DATA_DIR, key) + ".moving"));
  const m = await p.moveObject(key, "cold", { expectedSha256: sha(body) });
  check("move to HDD reports moved", m.moved === true && m.bytes === body.length, JSON.stringify(m));
  check("SSD copy is gone", !fs.existsSync(path.join(p.dirs.DATA_DIR, key)));
  check("stat now says cold", (await p.stat(key))?.tier === "cold");
  check("bytes read back identical from the HDD", sha(await readAll(p.openRead(key))) === sha(body));
  check("ranged read works from the HDD", (await readAll(p.openRead(key, { start: 10, end: 19 }))).equals(body.subarray(10, 20)));
  check("listDataObjects still lists it once", (await p.listDataObjects()).filter((k) => k === key).length === 1);
  check("moving again is a no-op", (await p.moveObject(key, "cold")).alreadyThere === true);

  console.log("\n3. trash and restore on the HDD");
  check("moveToTrash on an HDD file", (await p.moveToTrash(key)) === true && (await p.statTrash(key))?.tier === "cold");
  check("restore puts it back on the HDD", (await p.restoreFromTrash(key)) === true && (await p.stat(key))?.tier === "cold");

  console.log("\n4. archive drive unplugged (marker gone)");
  const marker = p.coldDirs.MARKER;
  fs.renameSync(marker, marker + ".away");
  await waitColdCache();
  check("stat is STORAGE_OFFLINE", await rejects(() => p.stat(key), "STORAGE_OFFLINE"));
  check("openRead is STORAGE_OFFLINE", await rejects(async () => p.openRead(key), "STORAGE_OFFLINE"));
  check("removeFromTrash is STORAGE_OFFLINE (never orphans bytes on the drive)", await rejects(() => p.removeFromTrash(key), "STORAGE_OFFLINE"));
  check("project removal is STORAGE_OFFLINE", await rejects(() => p.removeProjectStorage("6ab5046c8257b7a28f7a9980"), "STORAGE_OFFLINE"));
  const { storageKey: hotKey } = await put(Buffer.from("still uploading fine"));
  check("uploads still work on the SSD", (await p.stat(hotKey))?.tier === "hot");
  fs.renameSync(marker + ".away", marker);
  await waitColdCache();
  check("back online when the drive returns", (await p.stat(key))?.tier === "cold");

  console.log("\n5. move back to the SSD");
  const back = await p.moveObject(key, "hot", { expectedSha256: sha(body) });
  check("move to SSD", back.moved === true && (await p.stat(key))?.tier === "hot" && !fs.existsSync(path.join(p.coldDirs.DATA_DIR, key)));

  console.log("\n6. file trashed while it is being moved");
  const big = crypto.randomBytes(64 * 1048576);
  const { storageKey: bigKey } = await put(big);
  const moving = p.moveObject(bigKey, "cold");
  await new Promise((r) => setTimeout(r, 15));
  const trashed = await p.moveToTrash(bigKey);
  const res = await moving;
  check("trash during the move succeeded", trashed === true);
  check("the move reports the race and keeps no HDD copy", res.raced === true && !fs.existsSync(path.join(p.coldDirs.DATA_DIR, bigKey)), JSON.stringify(res));
  check("the bytes are in the SSD trash, intact", (await p.statTrash(bigKey))?.bytes === big.length);

  console.log("\n7. a different drive took the letter (no archive folder on it)");
  fs.renameSync(process.env.COLD_STORAGE_ROOT, process.env.COLD_STORAGE_ROOT + ".unplugged");
  await waitColdCache();
  check("not online", (await p.coldStatus()).online === false);
  check("initCold never creates the archive folder on it", (await p.initCold()).online === false && !fs.existsSync(process.env.COLD_STORAGE_ROOT));
  fs.renameSync(process.env.COLD_STORAGE_ROOT + ".unplugged", process.env.COLD_STORAGE_ROOT);
  await waitColdCache();
  check("our drive back: online again", (await p.coldStatus()).online === true);
} catch (e) {
  failN++;
  console.log("  FAIL unexpected:", e.stack || e.message);
} finally {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
  if (process.env.TIER_TEST_COLD_PARENT) fs.rmSync(COLD_SANDBOX, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${failN} failed`);
process.exit(failN ? 1 : 0);
