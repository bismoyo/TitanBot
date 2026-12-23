// rfdbService.js
// Reads RF Online data imported from rfdatabase.net (items, weapons, armor, ...).

import { getRfdbIndexKey, getRfdbEntryKey } from '../utils/database/keys.js';

export const RFDB_BASE_URL = 'https://rfdatabase.net';
export const RFDB_USER_AGENT = 'TitanBot-RFDB-Importer/1.0 (+https://github.com/bismoyo/TitanBot)';

// Supported entity kinds. `plural` is used in storage keys, `sitemapBase` in URLs.
export const RFDB_KINDS = {
    item: { kind: 'item', plural: 'items', label: 'Item', sitemapBase: 'item', sitemapCount: 6 },
    weapon: { kind: 'weapon', plural: 'weapons', label: 'Weapon', sitemapBase: 'weapon', sitemapCount: 5 },
    armor: { kind: 'armor', plural: 'armors', label: 'Armor', sitemapBase: 'armor', sitemapCount: 12 },
    monster: { kind: 'monster', plural: 'monsters', label: 'Monster', sitemapBase: 'monster', sitemapCount: 2 },
    accessories: { kind: 'accessories', plural: 'accessories', label: 'Accessories', sitemapBase: 'accessories', sitemapCount: 3 },
};

const INDEX_CACHE_TTL_MS = 10 * 60 * 1000;
const indexCache = new Map(); // kind -> { value, loadedAt }

export function getKindConfig(kind = 'item') {
    const config = RFDB_KINDS[String(kind ?? '').toLowerCase()];
    if (!config) {
        throw new Error(`Unknown RFDB kind: ${kind}`);
    }
    return config;
}

export function getKindSitemapUrl(kind, sitemapIndex) {
    const config = getKindConfig(kind);
    return `${RFDB_BASE_URL}/${config.sitemapBase}-sitemap${sitemapIndex}.xml`;
}

const KIND_SLUG_PATTERN = new RegExp(
    `/(?:${Object.values(RFDB_KINDS).map((config) => config.sitemapBase).join('|')})/([^/?#]+)`,
    'i',
);

export function urlToCode(url) {
    const match = String(url).match(KIND_SLUG_PATTERN);
    return match ? decodeURIComponent(match[1]) : String(url);
}

// Kept for older callers.
export const itemUrlToCode = urlToCode;

export function kindFromUrl(url) {
    const segment = String(url).match(/rfdatabase\.net\/([a-z-]+)\//i)?.[1]?.toLowerCase();
    for (const config of Object.values(RFDB_KINDS)) {
        if (segment === config.sitemapBase || segment === config.plural) {
            return config.kind;
        }
    }
    return 'item';
}

// ---------------------------------------------------------------------------
// HTML parsing helpers
// ---------------------------------------------------------------------------

const NAMED_ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
};

export function decodeEntities(text = '') {
    return String(text).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, entity) => {
        if (entity[0] === '#') {
            const isHex = entity[1]?.toLowerCase() === 'x';
            const codePoint = parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
            return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : match;
        }
        return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
    });
}

function stripTags(html = '') {
    return decodeEntities(
        String(html)
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<[^>]+>/g, ' '),
    );
}

function cleanText(html = '') {
    return stripTags(html).replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, ' ').trim();
}

function getMetaContent(html, property) {
    const tag = html.match(new RegExp(`<meta[^>]*property=["']${property}["'][^>]*>`, 'i'))?.[0];
    if (!tag) return null;
    const content = tag.match(/content=["']([^"']*)["']/i)?.[1];
    return content !== undefined ? decodeEntities(content) : null;
}

function parseCell(cellHtml = '') {
    const link = cellHtml.match(/<a[^>]*href=["']([^"']+)["']/i)?.[1] ?? null;
    const imgTag = cellHtml.match(/<img[^>]*>/i)?.[0] ?? '';
    const image = imgTag.match(/(?:data-src|src)=["'](https?:\/\/[^"']+)["']/i)?.[1] ?? null;

    return {
        text: cleanText(cellHtml),
        link: link ? decodeEntities(link) : null,
        image,
    };
}

function parseTableHeaders(tableHtml) {
    return [...tableHtml.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)].map((match) => cleanText(match[1]));
}

function parseTableBodyRows(tableHtml) {
    const tbody = tableHtml.match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/i)?.[1] ?? tableHtml;
    const rows = [];

    for (const rowMatch of tbody.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
        const cells = [...rowMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((cell) => parseCell(cell[1]));
        if (cells.length > 0) {
            rows.push(cells);
        }
    }

    return rows;
}

function extractTableById(html, tableId) {
    const pattern = new RegExp(`<table[^>]*id=["']${tableId}["'][^>]*>[\\s\\S]*?<\\/table>`, 'i');
    return html.match(pattern)?.[0] ?? null;
}

function parseProperties(region) {
    const properties = {};

    for (const tableMatch of region.matchAll(/<table(?![^>]*\bid=)[^>]*>[\s\S]*?<\/table>/gi)) {
        for (const cells of parseTableBodyRows(tableMatch[0])) {
            if (cells.length < 2) continue;
            const label = cells[0].text.replace(/\s*:\s*$/, '');
            if (!label || label in properties) continue;
            properties[label] = cells[1].text.replace(/^\s*:\s*/, '');
        }
    }

    return properties;
}

/**
 * Some pages (weapons, armor) put their stats in one paragraph:
 * <p><strong>Type</strong>: Knife<br><strong>Attack</strong>: 10 - 20</p>
 */
function parseInlineProperties(region) {
    let best = {};

    for (const paragraph of region.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)) {
        const properties = {};
        let lastLabel = null;

        for (const segment of paragraph[1].split(/<br\s*\/?>/i)) {
            const match = segment.match(/<strong>([\s\S]*?)<\/strong>\s*:?\s*([\s\S]*)/i);

            if (match) {
                const label = cleanText(match[1]).replace(/\s*:\s*$/, '');
                const value = cleanText(match[2]).replace(/^\s*:\s*/, '');
                if (!label) continue;
                properties[label] = value;
                lastLabel = label;
            } else if (lastLabel) {
                const continuation = cleanText(segment);
                if (continuation) {
                    properties[lastLabel] = `${properties[lastLabel]} ${continuation}`.trim();
                }
            }
        }

        if (Object.keys(properties).length > Object.keys(best).length) {
            best = properties;
        }
    }

    return best;
}

function parseDescription(region, properties) {
    const marker = region.match(/\[Description\][\s\S]*?<\/p>\s*<p[^>]*>([\s\S]*?)<\/p>/i);
    if (marker) return cleanText(marker[1]);
    return properties.Description || null;
}

function isFlagsTable(headers) {
    return headers.some((header) => /trade to player/i.test(header))
        && headers.some((header) => /sell to npc/i.test(header));
}

function parseFlags(html) {
    for (const match of html.matchAll(/<table[^>]*id=["'](tablepress(?:-[^"']*)?)["'][^>]*>[\s\S]*?<\/table>/gi)) {
        const tableHtml = match[0];
        const headers = parseTableHeaders(tableHtml);
        if (!isFlagsTable(headers)) continue;

        const firstRow = parseTableBodyRows(tableHtml)[0] ?? [];
        return headers
            .map((label, index) => ({ label, value: firstRow[index]?.text ?? '' }))
            .filter((flag) => flag.label && flag.value);
    }

    return [];
}

// ---------------------------------------------------------------------------
// Monster pages
// ---------------------------------------------------------------------------
// Monster pages (rfdatabase.net/monster/<slug>, read 2026-12-23) use a different layout:
// MONSTER INFORMATION holds a 3-icon header and a four-column stat table (label | value | label | value),
// OTHER INFO holds the extra notes, the drop list repeats in two grids, and the related quests are one table.

function parseTitle(html, url) {
    return getMetaContent(html, 'og:title')
        || cleanText(html.match(/class=["'][^"']*entry-title[^"']*["'][^>]*>([\s\S]*?)<\/h[1-6]>/i)?.[1] ?? '')
        || urlToCode(url);
}

// Tooltips are <sup title="... > ...">(?)</sup>: strip the whole element first so its title text
// (which can contain ">") does not leak into the label.
function monsterText(html = '') {
    return cleanText(String(html).replace(/<sup[^>]*>[\s\S]*?<\/sup>/gi, ' '));
}

function cleanLabel(label = '') {
    return monsterText(label).replace(/\s*\(\?\)\s*$/, '').trim();
}

function parseMonsterDescriptions(html) {
    const parts = [];
    for (const match of html.matchAll(/<div[^>]*class=["'][^"']*glightbox-desc[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi)) {
        const text = monsterText(match[1]);
        if (text && !parts.includes(text)) parts.push(text);
    }
    return parts.join(' • ');
}

function parseMonsterProperties(html) {
    const properties = {};
    const infoStart = html.search(/<h3[^>]*>\s*MONSTER INFORMATION\s*<\/h3>/i);
    const otherStart = html.search(/<h4[^>]*>\s*OTHER INFO\s*<\/h4>/i);
    const infoHtml = infoStart >= 0 ? html.slice(infoStart, otherStart > infoStart ? otherStart : undefined) : '';

    // Header icons: class ("Normal", "Champion", "PitBoss"), race ("Reptile Race") and, on some
    // monsters, the element ("Fire Elemental Resistance").
    for (const match of infoHtml.matchAll(/<td[^>]*class=["'][^"']*has-text-align-center[^"']*["'][^>]*>([\s\S]*?)<\/td>/gi)) {
        const text = monsterText(match[1]);
        if (!text) continue;
        if (/Elemental Resistance/i.test(text)) properties.Element = text.replace(/\s*Elemental Resistance\s*$/i, '').trim();
        else if (/\bRace\b/i.test(text)) properties.Race = text;
        else if (!('Class' in properties)) properties.Class = text;
    }

    // The stat table: each row holds two label/value pairs, and the last row spans all columns.
    const figure = infoHtml.match(/<figure[^>]*class=["'][^"']*\bmobs\b[^"']*["'][^>]*>([\s\S]*?)<\/figure>/i)?.[1] ?? infoHtml;
    for (const row of figure.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
        const rowHtml = row[1];
        const special = rowHtml.match(/<strong>([\s\S]*?)<\/strong>([\s\S]*)$/i);
        if (special) {
            const label = cleanLabel(special[1]).replace(/:$/, '').trim();
            if (label) properties[label] = monsterText(special[2]) || 'None';
            continue;
        }
        const cells = [...rowHtml.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((cell) => monsterText(cell[1]));
        for (let i = 0; i + 1 < cells.length; i += 2) {
            const label = cleanLabel(cells[i]);
            if (label && !(label in properties)) properties[label] = cells[i + 1];
        }
    }

    let otherHtml = '';
    if (otherStart >= 0) {
        const after = html.slice(otherStart);
        const end = after.search(/<form[^>]*role=["']search["']/i);
        const fallback = after.search(/<div[^>]*id=["']navpill["']/i);
        otherHtml = after.slice(0, end > 0 ? end : (fallback > 0 ? fallback : undefined));
    }

    const aka = otherHtml.match(/<p>\s*Also Known As\s*<\/p>[\s\S]*?<code>([\s\S]*?)<\/code>/i);
    if (aka) {
        const text = monsterText(aka[1]);
        if (text) properties['Also Known As'] = text;
    }

    const children = otherHtml.match(/<h5[^>]*>\s*Child Monsters\s*<\/h5>([\s\S]*?)<h5/i);
    if (children) {
        const text = monsterText(children[1]);
        if (text && !/^No child monsters$/i.test(text)) properties['Child Monsters'] = text;
    }

    const element = otherHtml.match(/<h5[^>]*>\s*Elemental Resistance\s*<\/h5>\s*<table[^>]*>([\s\S]*?)<\/table>/i);
    if (element) {
        const rows = [...element[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((row) =>
            [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((cell) => monsterText(cell[1])),
        );
        const heads = rows[0] ?? [];
        const values = rows[1] ?? [];
        const parts = heads
            .map((head, index) => (head ? `${head} ${values[index] ?? ''}`.trim() : ''))
            .filter(Boolean);
        if (parts.length > 0) properties['Elemental Resistance'] = parts.join(' • ');
    }

    const spawnTime = otherHtml.match(/<h5[^>]*>\s*Spawn Time\s*<\/h5>([\s\S]*?)<h5/i);
    if (spawnTime) {
        const text = monsterText(spawnTime[1]);
        if (text) properties['Spawn Time'] = text;
    }

    const spawnIn = otherHtml.match(/<h5[^>]*>\s*Spawn in\s*<\/h5>([\s\S]*?)(?:<\/div>|$)/i);
    if (spawnIn) {
        const links = [...spawnIn[1].matchAll(/<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)]
            .map((match) => monsterText(match[2]))
            .filter(Boolean);
        const text = links.length > 0 ? links.join(', ') : monsterText(spawnIn[1]);
        if (text) properties['Spawn in'] = text;
    }

    return properties;
}

function parseMonsterDrops(html) {
    const drops = new Map();
    const pattern = /<td[^>]*class=["'][^"']*dropItem[^"']*["'][^>]*>[\s\S]*?<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/td>\s*<td[^>]*class=["'][^"']*dropRate[^"']*["'][^>]*>([\s\S]*?)<\/td>/gi;

    for (const match of html.matchAll(pattern)) {
        const url = decodeEntities(match[1]);
        const name = monsterText(match[2]);
        const rate = monsterText(match[3]);
        if (name && !drops.has(url)) drops.set(url, { name, rate, url });
    }

    const rateValue = (rate) => {
        const hit = String(rate).match(/\d+(?:\.\d+)?/);
        return hit ? Number(hit[0]) : -1;
    };

    // The site lists the drop grid in data order (most rows at 0.00%); sort so useful rates come first.
    return [...drops.values()].sort((a, b) => rateValue(b.rate) - rateValue(a.rate) || a.name.localeCompare(b.name));
}

function parseMonsterQuests(html) {
    const table = html.match(/<table[^>]*id=["']related-quest-table["'][^>]*>([\s\S]*?)<\/table>/i)?.[1];
    if (!table) return [];
    const body = table.match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/i)?.[1] ?? table;
    const rows = [];

    for (const row of body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
        const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((cell) => cell[1]);
        if (cells.length < 4) continue;
        const link = cells[0].match(/<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
        const rewards = [...cells[3].matchAll(/data-tip=["']([^"']+)["']/gi)].map((match) => decodeEntities(match[1]));
        const race = monsterText(cells[2]) || decodeEntities(cells[2].match(/alt=["']([^"']+)["']/i)?.[1] ?? '');
        rows.push([
            { text: monsterText(link ? link[2] : cells[0]), link: link ? decodeEntities(link[1]) : null },
            { text: monsterText(cells[1]) },
            { text: race },
            { text: rewards.length > 0 ? rewards.join(', ') : monsterText(cells[3]) },
        ]);
    }

    return rows;
}

export function parseMonsterPage(html, url) {
    const properties = parseMonsterProperties(html);
    const sections = [];

    const drops = parseMonsterDrops(html);
    if (drops.length > 0) {
        sections.push({
            id: 'drop-list',
            format: 'lines',
            headers: ['Item', 'Rate'],
            rows: drops.map((drop) => [{ text: drop.name, link: drop.url }, { text: drop.rate }]),
        });
    }

    const quests = parseMonsterQuests(html);
    if (quests.length > 0) {
        sections.push({
            id: 'related-quest-table',
            format: 'lines',
            headers: ['Quest Title', 'Level', 'Race', 'Reward'],
            rows: quests,
        });
    }

    return {
        kind: 'monster',
        code: urlToCode(url),
        name: parseTitle(html, url),
        url: getMetaContent(html, 'og:url') || url,
        image: getMetaContent(html, 'og:image'),
        type: properties.Race ?? null,
        quantity: null,
        trade: null,
        description: parseMonsterDescriptions(html) || getMetaContent(html, 'og:description'),
        properties,
        flags: [],
        sections,
        parsedAt: new Date().toISOString(),
    };
}

// ---------------------------------------------------------------------------
// Parsing an entity page
// ---------------------------------------------------------------------------

// Item/weapon/armor pages can have a "Dropped by Monsters" tab after pills-tab. Its table
// (id="drop-monster-table", read 2026-12-23) has one row per drop: Image | Monster Name (link) | Level | Drop Rate.
// Items no monster drops have no such table.
function parseItemDrops(html) {
    const table = html.match(/<table[^>]*id=["']drop-monster-table["'][^>]*>([\s\S]*?)<\/table>/i)?.[1];
    if (!table) return [];
    const body = table.match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/i)?.[1] ?? table;
    const drops = [];
    const seen = new Set();

    for (const row of body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
        const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((cell) => cell[1]);
        if (cells.length < 4) continue;

        const nameLink = cells[1].match(/<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
        const url = nameLink
            ? decodeEntities(nameLink[1])
            : decodeEntities(cells[0].match(/href=["']([^"']+)["']/i)?.[1] ?? '');
        const name = cleanText(nameLink?.[2] ?? '') || decodeEntities(cells[1].match(/alt=["']([^"']+)["']/i)?.[1] ?? '');
        const level = cleanText(cells[2]);
        const rate = cleanText(cells[3]);
        if (!name) continue;

        // The site repeats a monster once per drop entry; skip exact duplicates but keep distinct rates.
        const key = `${url}|${level}|${rate}`;
        if (seen.has(key)) continue;
        seen.add(key);
        drops.push({ name, url, level, rate });
    }

    const rateValue = (rate) => {
        const hit = String(rate).match(/\d+(?:\.\d+)?/);
        return hit ? Number(hit[0]) : -1;
    };

    return drops.sort((a, b) => rateValue(b.rate) - rateValue(a.rate)
        || Number(a.level) - Number(b.level)
        || a.name.localeCompare(b.name));
}

/**
 * Parse an rfdatabase.net page (item, weapon, armor, monster, ...) into a plain object.
 * @param {string} html raw HTML of the page
 * @param {string} url canonical page URL
 */
export function parseRfdbPage(html, url) {
    const kind = kindFromUrl(url);
    if (kind === 'monster') return parseMonsterPage(html, url);

    const tabStart = html.search(/id=["']pills-tab["']/);
    const region = tabStart > -1 ? html.slice(0, tabStart) : html;

    const properties = { ...parseInlineProperties(region), ...parseProperties(region) };
    const name = parseTitle(html, url);

    const sections = [...html.matchAll(/<table[^>]*id=["'](tablepress-[^"']+)["'][^>]*>[\s\S]*?<\/table>/gi)]
        .map((match) => {
            const tableHtml = match[0];
            return {
                id: match[1],
                headers: parseTableHeaders(tableHtml),
                rows: parseTableBodyRows(tableHtml),
            };
        })
        .filter((section) => section.rows.length > 0 && !isFlagsTable(section.headers));

    const drops = parseItemDrops(html);
    if (drops.length > 0) {
        sections.push({
            id: 'drop-monster-table',
            format: 'lines',
            headers: ['Monster', 'Level', 'Drop Rate'],
            rows: drops.map((drop) => [
                { text: drop.name, link: drop.url || null },
                { text: drop.level },
                { text: drop.rate },
            ]),
        });
    }

    return {
        kind,
        code: urlToCode(url),
        name,
        url: getMetaContent(html, 'og:url') || url,
        image: getMetaContent(html, 'og:image'),
        type: properties.Type ?? null,
        quantity: properties.Quantity ?? null,
        trade: properties.Trade ?? null,
        description: parseDescription(region, properties) || getMetaContent(html, 'og:description'),
        properties,
        flags: parseFlags(html),
        sections,
        parsedAt: new Date().toISOString(),
    };
}

// Kept for older callers.
export const parseItemPage = (html, url) => parseRfdbPage(html, url);

export function toIndexEntry(entity) {
    return {
        kind: entity.kind ?? 'item',
        code: entity.code,
        name: entity.name,
        category: entity.type,
        url: entity.url,
        image: entity.image,
    };
}

// ---------------------------------------------------------------------------
// Bot data access
// ---------------------------------------------------------------------------

export function clearIndexCache(kind = null) {
    if (kind) {
        indexCache.delete(kind);
    } else {
        indexCache.clear();
    }
}

export async function getKindIndex(client, kind, { force = false } = {}) {
    const config = getKindConfig(kind);
    const now = Date.now();
    const cached = indexCache.get(config.kind);

    if (!force && cached && now - cached.loadedAt < INDEX_CACHE_TTL_MS) {
        return cached.value;
    }

    const raw = await client.db.get(getRfdbIndexKey(config.plural), []);
    const index = Array.isArray(raw) ? raw : [];
    indexCache.set(config.kind, { value: index, loadedAt: now });
    return index;
}

/**
 * Every entry from several kinds, each tagged with its `kind`.
 */
export async function getAllIndexes(client, kinds = Object.keys(RFDB_KINDS), options = {}) {
    const entries = [];

    for (const kind of kinds) {
        const index = await getKindIndex(client, kind, options);
        for (const entry of index) {
            entries.push({ ...entry, kind });
        }
    }

    return entries;
}

export async function getKindEntry(client, kind, code) {
    const config = getKindConfig(kind);
    const raw = await client.db.get(getRfdbEntryKey(config.kind, code), null);
    return raw && typeof raw === 'object' ? raw : null;
}

// Kept for older callers.
export async function getItem(client, code) {
    return getKindEntry(client, 'item', code);
}

/**
 * Rank entries for a query: exact name, prefix, word prefix, then substring.
 */
export function searchItems(index, query, limit = 25) {
    const normalized = String(query ?? '').trim().toLowerCase();
    if (!Array.isArray(index)) return [];
    if (!normalized) return index.slice(0, limit);

    const scored = [];
    for (const entry of index) {
        const name = String(entry.name ?? '').toLowerCase();
        if (!name) continue;

        let score = -1;
        if (name === normalized) score = 100;
        else if (name.startsWith(normalized)) score = 80;
        else if (name.split(/\s+/).some((word) => word.startsWith(normalized))) score = 60;
        else if (name.includes(normalized)) score = 40;

        if (score >= 0) {
            scored.push({ entry, score });
        }
    }

    return scored
        .sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name))
        .slice(0, limit)
        .map((match) => match.entry);
}
