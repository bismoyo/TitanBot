// rfdbService.js
// Reads RF Online item data imported from rfdatabase.net.

import { getRfdbIndexKey, getRfdbItemKey } from '../utils/database/keys.js';

export const RFDB_BASE_URL = 'https://rfdatabase.net';
export const RFDB_SITEMAP_COUNT = 6;
export const RFDB_USER_AGENT = 'TitanBot-RFDB-Importer/1.0 (+https://github.com/bismoyo/TitanBot)';

const INDEX_CACHE_TTL_MS = 10 * 60 * 1000;
let indexCache = { value: null, loadedAt: 0 };

export function getItemSitemapUrl(sitemapIndex) {
    return `${RFDB_BASE_URL}/item-sitemap${sitemapIndex}.xml`;
}

export function itemUrlToCode(url) {
    const match = String(url).match(/\/item\/([^/?#]+)/i);
    return match ? decodeURIComponent(match[1]) : String(url);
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

function parseSectionTable(html, tableId) {
    const tableHtml = extractTableById(html, tableId);
    if (!tableHtml) return null;

    return {
        id: tableId,
        headers: parseTableHeaders(tableHtml),
        rows: parseTableBodyRows(tableHtml),
    };
}

function parseProperties(region) {
    const properties = {};

    for (const tableMatch of region.matchAll(/<table(?![^>]*\bid=)[^>]*>[\s\S]*?<\/table>/gi)) {
        for (const cells of parseTableBodyRows(tableMatch[0])) {
            if (cells.length < 2) continue;
            const label = cells[0].text;
            if (!label || label in properties) continue;
            properties[label] = cells[1].text;
        }
    }

    return properties;
}

function parseDescription(region) {
    const match = region.match(/\[Description\][\s\S]*?<\/p>\s*<p[^>]*>([\s\S]*?)<\/p>/i);
    return match ? cleanText(match[1]) : null;
}

function parseFlags(html) {
    const tableHtml = extractTableById(html, 'tablepress');
    if (!tableHtml) return [];

    const headers = parseTableHeaders(tableHtml);
    const firstRow = parseTableBodyRows(tableHtml)[0] ?? [];

    return headers
        .map((label, index) => ({ label, value: firstRow[index]?.text ?? '' }))
        .filter((flag) => flag.label && flag.value);
}

// ---------------------------------------------------------------------------
// Parsing an item page
// ---------------------------------------------------------------------------

/**
 * Parse an rfdatabase.net item page into a plain object.
 * @param {string} html raw HTML of the page
 * @param {string} url canonical page URL
 */
export function parseItemPage(html, url) {
    const tabStart = html.search(/id=["']pills-tab["']/);
    const region = tabStart > -1 ? html.slice(0, tabStart) : html;

    const properties = parseProperties(region);
    const name = getMetaContent(html, 'og:title')
        || cleanText(html.match(/class=["'][^"']*entry-title[^"']*["'][^>]*>([\s\S]*?)<\/h[1-6]>/i)?.[1] ?? '')
        || itemUrlToCode(url);

    const sections = [...html.matchAll(/<table[^>]*id=["'](tablepress-[^"']+)["'][^>]*>[\s\S]*?<\/table>/gi)]
        .map((match) => parseSectionTable(match[0], match[1]))
        .filter(Boolean);

    return {
        code: itemUrlToCode(url),
        name,
        url: getMetaContent(html, 'og:url') || url,
        image: getMetaContent(html, 'og:image'),
        type: properties.Type ?? null,
        quantity: properties.Quantity ?? null,
        trade: properties.Trade ?? null,
        description: parseDescription(region) || getMetaContent(html, 'og:description'),
        flags: parseFlags(html),
        sections,
        parsedAt: new Date().toISOString(),
    };
}

export function toIndexEntry(item) {
    return {
        code: item.code,
        name: item.name,
        category: item.type,
        url: item.url,
        image: item.image,
    };
}

// ---------------------------------------------------------------------------
// Bot data access
// ---------------------------------------------------------------------------

export async function getItemIndex(client, { force = false } = {}) {
    const now = Date.now();
    if (!force && indexCache.value && now - indexCache.loadedAt < INDEX_CACHE_TTL_MS) {
        return indexCache.value;
    }

    const raw = await client.db.get(getRfdbIndexKey(), []);
    const index = Array.isArray(raw) ? raw : [];
    indexCache = { value: index, loadedAt: now };
    return index;
}

export function clearItemIndexCache() {
    indexCache = { value: null, loadedAt: 0 };
}

/**
 * Category name -> item count, sorted by count (desc) then name.
 */
export function getCategorySummary(index) {
    const counts = new Map();

    for (const entry of Array.isArray(index) ? index : []) {
        const category = entry.category ? String(entry.category).trim() : 'Uncategorized';
        counts.set(category, (counts.get(category) ?? 0) + 1);
    }

    return [...counts.entries()]
        .map(([category, count]) => ({ category, count }))
        .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));
}

export function getItemsByCategory(index, category) {
    const normalized = String(category ?? '').trim().toLowerCase();
    const entries = Array.isArray(index) ? index : [];
    if (!normalized) return entries;

    return entries.filter((entry) => {
        const entryCategory = entry.category ? String(entry.category).trim() : 'Uncategorized';
        return entryCategory.toLowerCase() === normalized;
    });
}

/**
 * Rank items for a query: exact name, prefix, word prefix, then substring.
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

export async function getItem(client, code) {
    const raw = await client.db.get(getRfdbItemKey(code), null);
    return raw && typeof raw === 'object' ? raw : null;
}
