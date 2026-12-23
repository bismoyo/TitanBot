// itemView.js
// Builds paginated Discord embeds for an RFDB entity (item, weapon, armor, ...).

import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { createEmbed } from '../../../utils/embeds.js';

const FIELD_VALUE_LIMIT = 1024;
const EMBED_CHAR_BUDGET = 5600;
const MAX_FIELDS = 25;
const MAX_COLUMN_WIDTH = 30;
const INLINE_VALUE_MAX_LENGTH = 40;

const KIND_LABELS = {
    item: 'Item',
    weapon: 'Weapon',
    armor: 'Armor',
    monster: 'Monster',
};

const KIND_COLORS = {
    item: 'success',
    weapon: 'error',
    armor: 'info',
    monster: 'warning',
};

const SECTION_LABELS = {
    'tablepress-boxitem': 'Contains',
    'tablepress-combinationindex': 'Obtainable From',
    'tablepress-weapon': 'Weapon Stats',
    'tablepress-upgrade': 'Upgrade',
    'tablepress-consumableitems': 'Consumable Items',
    'drop-monster-table': 'Dropped by Monsters',
};

const FLAG_SHORT_LABELS = {
    'trade to player': 'Player',
    'sell to npc': 'NPC',
    'store to bank': 'Bank',
    'drop to ground': 'Drop',
};

function truncate(text, max) {
    const value = String(text ?? '');
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function sectionLabel(section) {
    if (SECTION_LABELS[section.id]) return SECTION_LABELS[section.id];
    return section.id
        .replace(/^tablepress-/, '')
        .replace(/[-_]/g, ' ')
        .replace(/\b\w/g, (char) => char.toUpperCase());
}

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------

function buildStatFields(entity) {
    const fields = [];
    const properties = entity.properties ?? {};
    const entries = Object.entries(properties).filter(([name, value]) => value && name !== 'Description');

    if (entries.length > 0) {
        for (const [name, value] of entries) {
            fields.push({
                name,
                value: String(value),
                inline: String(value).length <= INLINE_VALUE_MAX_LENGTH,
            });
        }
        return fields;
    }

    if (entity.type) fields.push({ name: 'Type', value: entity.type, inline: true });
    if (entity.quantity) fields.push({ name: 'Quantity', value: entity.quantity, inline: true });
    if (entity.trade) fields.push({ name: 'Trade', value: entity.trade, inline: true });
    return fields;
}

function buildFlagField(entity) {
    if (!Array.isArray(entity.flags) || entity.flags.length === 0) return null;

    const parts = entity.flags.map((flag) => {
        const short = FLAG_SHORT_LABELS[String(flag.label).toLowerCase()] || flag.label;
        return `${short}: **${flag.value}**`;
    });

    return { name: 'Flags', value: parts.join(' • '), inline: false };
}

function cellText(row, column) {
    return String(row[column.index]?.text ?? '').replace(/\s+/g, ' ').trim();
}

function formatSectionLines(section) {
    const columns = section.headers
        .map((header, index) => ({ header, index }))
        .filter((column) => column.header.toLowerCase() !== 'image')
        .filter((column) => section.rows.some((row) => cellText(row, column)));

    if (columns.length === 0) return [];

    // Small tables (e.g. weapon stats, obtainable from) are nicer as plain lines with clickable links.
    // A section can also ask for lines explicitly (long texts such as monster drops and quests).
    if (section.format === 'lines' || section.rows.length <= 2) {
        return section.rows.map((row) => {
            const parts = columns
                .map((column) => {
                    const cell = row[column.index];
                    if (!cell?.text) return '';
                    return cell.link ? `[${cell.text}](${cell.link})` : cell.text;
                })
                .filter(Boolean);
            return parts.length > 0 ? `• ${parts.join(' | ')}` : null;
        }).filter(Boolean);
    }

    // Bigger tables become an aligned monospace table.
    const widths = columns.map((column) => Math.min(
        MAX_COLUMN_WIDTH,
        Math.max(column.header.length, ...section.rows.map((row) => cellText(row, column).length)),
    ));

    const formatRow = (values) => values
        .map((value, index) => truncate(value, widths[index]).padEnd(widths[index]))
        .join('  ')
        .trimEnd();

    const lines = [];
    lines.push(formatRow(columns.map((column) => column.header)));
    lines.push(widths.map((width) => '-'.repeat(width)).join('  ').trimEnd());

    for (const row of section.rows) {
        lines.push(formatRow(columns.map((column) => cellText(row, column))));
    }

    return lines;
}

function buildSectionFields(section) {
    const lines = formatSectionLines(section);
    if (lines.length === 0) return [];

    const label = sectionLabel(section);
    // Only aligned tables go in a code block: markdown links inside ``` are shown as raw text.
    // "lines" sections (monster drops, quests, dropped by monsters) stay plain so names are clickable.
    const isTable = section.format !== 'lines' && section.rows.length > 2;
    const chunks = [];
    let buffer = [];

    const render = (rows) => (isTable ? ['```', ...rows, '```'].join('\n') : rows.join('\n'));

    for (const line of lines) {
        const safeLine = truncate(line, FIELD_VALUE_LIMIT - 12);
        if (buffer.length > 0 && render([...buffer, safeLine]).length > FIELD_VALUE_LIMIT) {
            chunks.push(render(buffer));
            buffer = [];
        }
        buffer.push(safeLine);
    }

    if (buffer.length > 0) chunks.push(render(buffer));

    return chunks.map((value, index) => ({
        name: chunks.length > 1 ? `${label} (${index + 1}/${chunks.length})` : label,
        value,
        inline: false,
    }));
}

function paginateFields(blocks, charBudget) {
    const pages = [];
    let current = { fields: [], chars: 0 };

    const flush = () => {
        if (current.fields.length > 0) pages.push(current);
        current = { fields: [], chars: 0 };
    };

    for (const block of blocks) {
        const size = block.name.length + block.value.length;

        if (current.fields.length >= MAX_FIELDS || current.chars + size > charBudget) {
            flush();
        }

        current.fields.push(block);
        current.chars += size;
    }

    flush();
    return pages.length > 0 ? pages : [{ fields: [], chars: 0 }];
}

function buildPagerButtons(entity, page, totalPages) {
    if (totalPages <= 1) return [];

    const kind = entity.kind ?? 'item';
    return [
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`wiki_item:${kind}:${entity.code}:${page - 1}`)
                .setLabel('Previous')
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(page <= 0),
            new ButtonBuilder()
                .setCustomId(`wiki_item:${kind}:${entity.code}:${page + 1}`)
                .setLabel('Next')
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(page >= totalPages - 1),
        ),
    ];
}

// ---------------------------------------------------------------------------
// Public view
// ---------------------------------------------------------------------------

/**
 * Build the embed and component rows for one page of an entity.
 * @returns {{ embed: import('discord.js').EmbedBuilder, components: ActionRowBuilder[] }}
 */
export function buildItemView(entity, pageIndex = 0) {
    const kind = entity.kind ?? 'item';
    const kindLabel = KIND_LABELS[kind] ?? 'Item';

    const blocks = [
        ...buildStatFields(entity),
        buildFlagField(entity),
        ...(entity.sections ?? []).flatMap((section) => buildSectionFields(section)),
    ].filter(Boolean);

    const titleBase = `[${kindLabel}] ${truncate(entity.name, 150)}`;
    const descriptionText = entity.description ? `> ${truncate(entity.description, 1500)}` : '';
    // Discord allows 6000 chars per embed in total; keep room for title, description and footer.
    const charBudget = Math.max(
        1000,
        EMBED_CHAR_BUDGET - (titleBase.length + 20 + descriptionText.length + 60),
    );

    const pages = paginateFields(blocks, charBudget);
    const page = Math.min(Math.max(0, Number(pageIndex) || 0), pages.length - 1);
    const pageLabel = pages.length > 1 ? ` (${page + 1}/${pages.length})` : '';

    const description = page === 0 ? descriptionText : '';

    const embed = createEmbed({
        title: `${titleBase}${pageLabel}`,
        description,
        color: KIND_COLORS[kind] ?? 'info',
        fields: pages[page].fields,
        thumbnail: page === 0 ? entity.image : null,
        url: entity.url || null,
        footer: `Page ${page + 1}/${pages.length} • Data from rfdatabase.net`,
        timestamp: false,
    });

    return {
        embed,
        components: buildPagerButtons(entity, page, pages.length),
    };
}
