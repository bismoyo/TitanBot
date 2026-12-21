// Import RF Online item data from rfdatabase.net into the TitanBot database.
//
// Usage (from the repo root):
//   node scripts/import-rfdb-items.js                    # full import (resumable)
//   node scripts/import-rfdb-items.js --limit=50         # try 50 items
//   node scripts/import-rfdb-items.js --sitemaps=1       # only sitemap 1
//   node scripts/import-rfdb-items.js --force            # re-import everything
//   node scripts/import-rfdb-items.js --out=data/rfdb.json --limit=20   # no DB needed
//
// Requires POSTGRES_URL (or DATABASE_URL) in .env for the database mode.
// The import is polite: one request at a time with a delay (default 1000ms).

import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs/promises';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const { parseItemPage, toIndexEntry, itemUrlToCode, getItemSitemapUrl, RFDB_SITEMAP_COUNT, RFDB_USER_AGENT } =
    await import('../src/services/rfdbService.js');
const { getRfdbIndexKey, getRfdbItemKey } = await import('../src/utils/database/keys.js');
const { logger } = await import('../src/utils/logger.js');

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const hasFlag = (name) => args.includes(`--${name}`);

function getArg(name, fallback = null) {
    const hit = args.find((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));
    if (!hit) return fallback;
    if (hit === `--${name}`) return true;
    return hit.slice(name.length + 3);
}

const delayMs = Math.max(0, Number(getArg('delay', process.env.RFDB_DELAY_MS ?? 1000)) || 0);
const limit = Math.max(0, Number(getArg('limit', 0)) || 0);
const outArg = getArg('out', null);
const outFile = typeof outArg === 'string' ? outArg : null;
const force = hasFlag('force');
const sitemapArg = getArg('sitemaps', null);
const sitemapIndexes = typeof sitemapArg === 'string'
    ? sitemapArg.split(',').map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= RFDB_SITEMAP_COUNT)
    : Array.from({ length: RFDB_SITEMAP_COUNT }, (_, i) => i + 1);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

async function fetchText(url, retries = 3) {
    for (let attempt = 1; attempt <= retries; attempt += 1) {
        try {
            const response = await fetch(url, {
                headers: { 'User-Agent': RFDB_USER_AGENT },
                signal: AbortSignal.timeout(30000),
            });
            if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
            return await response.text();
        } catch (error) {
            if (attempt === retries) throw error;
            logger.warn(`Fetch failed (attempt ${attempt}/${retries}): ${error.message}`);
            await sleep(2000 * attempt);
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
// Storage setup
// ---------------------------------------------------------------------------

let db = null;
if (!outFile) {
    const { initializeDatabase } = await import('../src/utils/database/wrapper.js');
    const initialized = await initializeDatabase();
    db = initialized.db;

    if (db.isDegraded?.()) {
        logger.error('PostgreSQL is not available. Set POSTGRES_URL in .env, or use --out=<file> for a DB-less test run.');
        process.exit(1);
    }
}

const indexMap = new Map();

if (db) {
    const raw = await db.get(getRfdbIndexKey(), []);
    for (const entry of Array.isArray(raw) ? raw : []) {
        if (entry?.code) indexMap.set(entry.code, entry);
    }
} else if (outFile) {
    try {
        const previous = JSON.parse(await fs.readFile(outFile, 'utf8'));
        for (const entry of Array.isArray(previous.index) ? previous.index : []) {
            if (entry?.code) indexMap.set(entry.code, entry);
        }
    } catch {
        // no previous export, start fresh
    }
}

const INDEX_WRITE_EVERY = 100;
const outItems = new Map();

async function writeIndex() {
    if (db) {
        await db.set(getRfdbIndexKey(), [...indexMap.values()]);
    }
}

// ---------------------------------------------------------------------------
// Main import
// ---------------------------------------------------------------------------

const urls = [];
for (const sitemapIndex of sitemapIndexes) {
    const sitemapUrl = getItemSitemapUrl(sitemapIndex);
    const xml = await fetchText(sitemapUrl);
    const entries = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((match) => match[1]);
    urls.push(...entries);
    logger.info(`Sitemap ${sitemapIndex}: ${entries.length} URLs`);
}

const uniqueUrls = [...new Set(urls)];
logger.info(`Importing ${limit > 0 ? `up to ${limit} of ` : ''}${uniqueUrls.length} item URLs (delay ${delayMs}ms)...`);

let done = 0;
let failed = 0;
let skipped = 0;
let pendingIndexWrite = 0;
const failures = [];

for (const url of uniqueUrls) {
    if (limit > 0 && done >= limit) break;

    const code = itemUrlToCode(url);

    if (!force && indexMap.has(code)) {
        skipped += 1;
        continue;
    }

    try {
        const html = await fetchText(url);
        const item = parseItemPage(html, url);

        if (db) {
            await db.set(getRfdbItemKey(code), item);
        } else {
            outItems.set(code, item);
        }

        indexMap.set(code, toIndexEntry(item));
        done += 1;
        pendingIndexWrite += 1;

        if (pendingIndexWrite >= INDEX_WRITE_EVERY) {
            await writeIndex();
            pendingIndexWrite = 0;
        }

        if (done % 25 === 0) {
            logger.info(`Imported ${done} items (${skipped} skipped, ${failed} failed) - last: ${item.name}`);
        }
    } catch (error) {
        failed += 1;
        failures.push({ url, error: error.message });
        logger.warn(`Failed ${url}: ${error.message}`);
    }

    if (delayMs > 0) {
        await sleep(delayMs);
    }
}

await writeIndex();

if (outFile) {
    const payload = {
        index: [...indexMap.values()],
        items: Object.fromEntries(outItems),
    };
    await fs.mkdir(path.dirname(path.resolve(outFile)), { recursive: true });
    await fs.writeFile(outFile, JSON.stringify(payload, null, 2), 'utf8');
    logger.info(`Wrote ${outItems.size} items to ${outFile}`);
}

logger.info(`Import finished: ${done} imported, ${skipped} skipped, ${failed} failed.`);
if (failures.length > 0) {
    logger.warn(`Failed URLs (${failures.length}):`);
    for (const failure of failures) {
        logger.warn(`  - ${failure.url}: ${failure.error}`);
    }
    process.exitCode = 1;
}

// Close the PostgreSQL pool so the process can exit.
if (db) {
    const { pgDb } = await import('../src/utils/postgresDatabase.js');
    await pgDb.disconnect();
}
