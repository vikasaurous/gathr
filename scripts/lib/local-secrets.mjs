import { existsSync, readFileSync } from "node:fs";

/**
 * Reads configured secret literals from a local `.env` file so build/artifact
 * checks can fail if any local secret is embedded in output files.
 */
export function readLocalSecrets(keys, envPath = ".env.local") {
  if (!existsSync(envPath)) return [];
  const allowed = new Set(keys);
  const entries = [];
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!allowed.has(key)) continue;
    const val = trimmed
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (val.length >= 8) entries.push({ key, val });
  }
  return entries;
}
