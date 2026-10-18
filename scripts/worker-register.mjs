// scripts/worker-register.mjs
// Loader for long-running processes (the storage worker): registers the "@/"
// alias hook and loads .env itself. alias-register.mjs uses the dotenv package,
// which is a devDependency and may be absent from a production install; a
// process PM2 restarts on its own must not depend on it.
// Used via `node --import ./scripts/worker-register.mjs <script>`.
import { register } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";

register("./alias-hooks.mjs", import.meta.url);

for (const name of [".env.local", ".env"]) {
  let text;
  try { text = readFileSync(path.join(process.cwd(), name), "utf8"); } catch { continue; }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trimStart().startsWith("#")) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v; // the real environment wins
  }
}
