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

export function urlToCode(url) {
    const match = String(url).match(/\/(?:item|weapon|armor)\/([^/?#]+)/i);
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
// Parsing an entity page
// ---------------------------------------------------------------------------

/**
 * Parse an rfdatabase.net page (item, weapon, armor, ...) into a plain object.
 * @param {string} html raw HTML of the page
 * @param {string} url canonical page URL
 */
export function parseRfdbPage(html, url) {
    const kind = kindFromUrl(url);
    const tabStart = html.search(/id=["']pills-tab["']/);
    const region = tabStart > -1 ? html.slice(0, tabStart) : html;

    const properties = { ...parseInlineProperties(region), ...parseProperties(region) };
    const name = getMetaContent(html, 'og:title')
        || cleanText(html.match(/class=["'][^"']*entry-title[^"']*["'][^>]*>([\s\S]*?)<\/h[1-6]>/i)?.[1] ?? '')
        || urlToCode(url);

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
export async function getAllIndexes(client, kinds = ['item', 'weapon'], options = {}) {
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
