#!/usr/bin/env node
/**
 * Phase 10 artifact verification for the compiled Nitro Cloudflare Worker.
 *
 * Verifies:
 *   1. `.output/server/wrangler.json` configures `main: "index.mjs"`, top-level
 *      `triggers.crons`, and separate `staging` / `production` environments with
 *      non-empty distinct names, `APP_ENV` vars, explicit crons, and zero secrets.
 *   2. `.output/server/index.mjs` registers `cloudflare:scheduled` +
 *      `runScheduledMaintenance` and exports `default.fetch` + `default.scheduled`.
 *   3. No `.env.local` secret values or `postgresql://` URIs are baked into
 *      `.output/server/`.
 *   4. Invoking `default.scheduled()` with empty env skips safely, maintenance
 *      paths return 404 on `default.fetch()`, and unauthenticated `/api/workspace`
 *      fails closed (401/503) without stack traces.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readLocalSecrets } from "./lib/local-secrets.mjs";

const SERVER_DIR = resolve(process.argv[2] ?? ".output/server");
const WRANGLER_PATH = join(SERVER_DIR, "wrangler.json");
const WORKER_PATH = join(SERVER_DIR, "index.mjs");
const EXPECTED_CRON = "*/5 * * * *";

const SECRET_ENV_KEYS = [
  "DATABASE_URL",
  "BETTER_AUTH_SECRET",
  "GOOGLE_CLIENT_SECRET",
  "RESEND_API_KEY",
  "B2_APPLICATION_KEY_ID",
  "B2_APPLICATION_KEY",
  "ADMIN_EMAILS",
];

function fail(message, code = 1) {
  console.error(`ERROR: ${message}`);
  process.exit(code);
}

function* walkJs(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) yield* walkJs(full);
    else if (/\.(js|mjs|json)$/.test(name)) yield full;
  }
}

if (!existsSync(WRANGLER_PATH) || !existsSync(WORKER_PATH)) {
  fail(`Built Cloudflare Worker not found in ${SERVER_DIR}. Run "npm run build" first.`, 2);
}

const wrangler = JSON.parse(readFileSync(WRANGLER_PATH, "utf8"));
if (wrangler.main !== "index.mjs") {
  fail(`wrangler.json main must be "index.mjs" (found ${JSON.stringify(wrangler.main)}).`);
}
if (!Array.isArray(wrangler.triggers?.crons) || !wrangler.triggers.crons.includes(EXPECTED_CRON)) {
  fail(`wrangler.json top-level triggers.crons must include "${EXPECTED_CRON}".`);
}

for (const envName of ["staging", "production"]) {
  const envBlock = wrangler.env?.[envName];
  if (!envBlock) fail(`wrangler.json is missing env.${envName}.`);
  if (!envBlock.name || typeof envBlock.name !== "string") {
    fail(`wrangler.json env.${envName}.name must be set.`);
  }
  if (envBlock.vars?.APP_ENV !== envName) {
    fail(`wrangler.json env.${envName}.vars.APP_ENV must be "${envName}".`);
  }
  if (
    !Array.isArray(envBlock.triggers?.crons) ||
    !envBlock.triggers.crons.includes(EXPECTED_CRON)
  ) {
    fail(`wrangler.json env.${envName}.triggers.crons must include "${EXPECTED_CRON}".`);
  }
  for (const secretKey of SECRET_ENV_KEYS) {
    if (envBlock.vars && secretKey in envBlock.vars) {
      fail(`wrangler.json env.${envName}.vars must never define secret "${secretKey}".`);
    }
  }
}
if (wrangler.env.staging.name === wrangler.env.production.name) {
  fail("wrangler.json staging and production Worker names must be distinct.");
}

const workerSource = readFileSync(WORKER_PATH, "utf8");
if (
  !workerSource.includes("cloudflare:scheduled") ||
  !workerSource.includes("runScheduledMaintenance")
) {
  fail(
    "Compiled index.mjs is missing cloudflare:scheduled / runScheduledMaintenance registration.",
  );
}

const HARDCODED_DB_URI_REGEX = /postgres(?:ql)?:\/\/[^$\s"'`<>]+@[^\s"'`<>]+/i;

const localSecrets = readLocalSecrets(SECRET_ENV_KEYS);
let scannedFiles = 0;
for (const file of walkJs(SERVER_DIR)) {
  scannedFiles += 1;
  const content = readFileSync(file, "utf8");
  if (HARDCODED_DB_URI_REGEX.test(content)) {
    fail(`${file} contains a hardcoded PostgreSQL connection string with credentials.`);
  }
  for (const { key, val } of localSecrets) {
    if (content.includes(val)) {
      fail(`${file} embeds literal value of ${key} from .env.local.`);
    }
  }
}

const prevDb = process.env.DATABASE_URL;
delete process.env.DATABASE_URL;
try {
  const mod = await import(pathToFileURL(WORKER_PATH).href);
  if (typeof mod.default?.fetch !== "function") {
    fail("Compiled Worker default export is missing fetch().");
  }
  if (typeof mod.default?.scheduled !== "function") {
    fail("Compiled Worker default export is missing scheduled().");
  }

  const waitPromises = [];
  const ctx = {
    waitUntil(promise) {
      waitPromises.push(Promise.resolve(promise));
    },
    passThroughOnException() {},
  };

  mod.default.scheduled({ cron: EXPECTED_CRON, scheduledTime: Date.now() }, {}, ctx);
  await Promise.all(waitPromises);

  for (const forbiddenPath of [
    "/api/maintenance",
    "/api/reconcile",
    "/api/cleanup",
    "/api/outbox",
  ]) {
    const res = await mod.default.fetch(
      new Request(`https://worker-check.test${forbiddenPath}`, { method: "POST" }),
      {},
      ctx,
    );
    if (res.status !== 404) {
      fail(`Internal maintenance probe ${forbiddenPath} returned ${res.status}, expected 404.`);
    }
  }

  const wsRes = await mod.default.fetch(
    new Request("https://worker-check.test/api/workspace", { method: "GET" }),
    {},
    ctx,
  );
  if (wsRes.status !== 401 && wsRes.status !== 503) {
    fail(`Unauthenticated /api/workspace returned ${wsRes.status}, expected 401 or 503.`);
  }
  const wsBody = await wsRes.text();
  if (wsBody.toLowerCase().includes("stack") || wsBody.toLowerCase().includes("postgresql://")) {
    fail("Unauthenticated /api/workspace error response leaked stack trace or DB URI.");
  }
} finally {
  if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
}

console.log(
  `OK: verified Worker artifact (${scannedFiles} server files), staging/production Wrangler configs, Cron "${EXPECTED_CRON}", scheduled() handler, and fail-closed HTTP boundary.`,
);
