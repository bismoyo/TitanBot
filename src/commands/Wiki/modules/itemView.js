// itemView.js
// Builds paginated Discord embeds for an RFDB entity (item, weapon, armor, ...).

import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { createEmbed } from '../../../utils/embeds.js';

const FIELD_VALUE_LIMIT = 1024;
const EMBED_CHAR_BUDGET = 5600;
const MAX_FIELDS = 25;

const SECTION_LABELS = {
    'tablepress-boxitem': 'Contains',
    'tablepress-combinationindex': 'Obtainable From',
    'tablepress-weapon': 'Weapon Stats',
    'tablepress-upgrade': 'Upgrade',
    'tablepress-consumableitems': 'Consumable Items',
};

function sectionLabel(section) {
    if (SECTION_LABELS[section.id]) return SECTION_LABELS[section.id];
    return section.id
        .replace(/^tablepress-/, '')
        .replace(/[-_]/g, ' ')
        .replace(/\b\w/g, (char) => char.toUpperCase());
}

function formatCell(cell) {
    if (!cell?.text) return '';
    return cell.link ? `[${cell.text}](${cell.link})` : cell.text;
}

function formatSectionLines(section) {
    const lines = [];

    for (const row of section.rows) {
        const parts = [];
        section.headers.forEach((header, index) => {
            const cell = row[index];
            if (!cell) return;
            if (header.toLowerCase() === 'image') return;
            const text = formatCell(cell);
            if (!text) return;
            parts.push(text);
        });

        if (parts.length > 0) {
            lines.push(`• ${parts.join(' | ')}`);
        }
    }

    return lines;
}

function buildSections(entity) {
    const sections = [];

    const details = [];
    const properties = entity.properties ?? {};
    if (Object.keys(properties).length > 0) {
        for (const [name, value] of Object.entries(properties)) {
            if (!value || name === 'Description') continue;
            details.push(`**${name}:** ${value}`);
        }
    } else {
        if (entity.type) details.push(`**Type:** ${entity.type}`);
        if (entity.quantity) details.push(`**Quantity:** ${entity.quantity}`);
        if (entity.trade) details.push(`**Trade:** ${entity.trade}`);
    }
    if (details.length > 0) {
        sections.push({ name: 'Details', lines: details });
    }

    if (Array.isArray(entity.flags) && entity.flags.length > 0) {
        sections.push({
            name: 'Flags',
            lines: entity.flags.map((flag) => `• ${flag.label}: **${flag.value}**`),
        });
    }

    for (const section of entity.sections ?? []) {
        const lines = formatSectionLines(section);
        if (lines.length > 0) {
            sections.push({ name: sectionLabel(section), lines });
        }
    }

    return sections;
}

function splitIntoChunks(lines) {
    const chunks = [];
    let buffer = '';

    for (const line of lines) {
        const candidate = buffer ? `${buffer}\n${line}` : line;
        if (candidate.length > FIELD_VALUE_LIMIT) {
            if (buffer) chunks.push(buffer);
            buffer = line.slice(0, FIELD_VALUE_LIMIT);
        } else {
            buffer = candidate;
        }
    }

    if (buffer) chunks.push(buffer);
    return chunks;
}

function paginateSections(sections) {
    const pages = [];
    let current = { fields: [], chars: 0 };

    const flush = () => {
        if (current.fields.length > 0) pages.push(current);
        current = { fields: [], chars: 0 };
    };

    for (const section of sections) {
        const chunks = splitIntoChunks(section.lines);

        chunks.forEach((chunk, index) => {
            const name = chunks.length > 1
                ? `${section.name} (${index + 1}/${chunks.length})`
                : section.name;

            if (current.fields.length >= MAX_FIELDS || current.chars + name.length + chunk.length > EMBED_CHAR_BUDGET) {
                flush();
            }

            current.fields.push({ name, value: chunk });
            current.chars += name.length + chunk.length;
        });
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

/**
 * Build the embed and component rows for one page of an entity.
 * @returns {{ embed: import('discord.js').EmbedBuilder, components: ActionRowBuilder[] }}
 */
export function buildItemView(entity, pageIndex = 0) {
    const pages = paginateSections(buildSections(entity));
    const page = Math.min(Math.max(0, Number(pageIndex) || 0), pages.length - 1);
    const pageLabel = pages.length > 1 ? ` (${page + 1}/${pages.length})` : '';

    const embed = createEmbed({
        title: `${entity.name}${pageLabel}`,
        description: page === 0 ? (entity.description || '') : '',
        color: 'info',
        fields: pages[page].fields,
        thumbnail: page === 0 ? entity.image : null,
        url: entity.url || null,
        footer: 'Data from rfdatabase.net',
        timestamp: false,
    });

    return {
        embed,
        components: buildPagerButtons(entity, page, pages.length),
    };
}
