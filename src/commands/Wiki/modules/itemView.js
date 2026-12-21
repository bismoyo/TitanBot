// itemView.js
// Builds paginated Discord embeds for an RFDB item.

import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { createEmbed } from '../../../utils/embeds.js';

const FIELD_VALUE_LIMIT = 1024;
const EMBED_CHAR_BUDGET = 5600;
const MAX_FIELDS = 25;

const SECTION_LABELS = {
    'tablepress-boxitem': 'Contains',
    'tablepress-combinationindex': 'Obtainable From',
};

function sectionLabel(section) {
    return SECTION_LABELS[section.id] || section.id.replace(/^tablepress-/, '').replace(/-/g, ' ');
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

function buildSections(item) {
    const sections = [];

    const detailLines = [];
    if (item.type) detailLines.push(`**Type:** ${item.type}`);
    if (item.quantity) detailLines.push(`**Quantity:** ${item.quantity}`);
    if (item.trade) detailLines.push(`**Trade:** ${item.trade}`);
    if (detailLines.length > 0) {
        sections.push({ name: 'Details', lines: detailLines });
    }

    if (Array.isArray(item.flags) && item.flags.length > 0) {
        sections.push({
            name: 'Flags',
            lines: item.flags.map((flag) => `• ${flag.label}: **${flag.value}**`),
        });
    }

    for (const section of item.sections ?? []) {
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

function buildPagerButtons(item, page, totalPages) {
    if (totalPages <= 1) return [];

    return [
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`wiki_item:${item.code}:${page - 1}`)
                .setLabel('Previous')
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(page <= 0),
            new ButtonBuilder()
                .setCustomId(`wiki_item:${item.code}:${page + 1}`)
                .setLabel('Next')
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(page >= totalPages - 1),
        ),
    ];
}

/**
 * Build the embed and component rows for one page of an item.
 * @returns {{ embed: import('discord.js').EmbedBuilder, components: ActionRowBuilder[] }}
 */
export function buildItemView(item, pageIndex = 0) {
    const pages = paginateSections(buildSections(item));
    const page = Math.min(Math.max(0, Number(pageIndex) || 0), pages.length - 1);
    const pageLabel = pages.length > 1 ? ` (${page + 1}/${pages.length})` : '';

    const embed = createEmbed({
        title: `${item.name}${pageLabel}`,
        description: page === 0 ? (item.description || '') : '',
        color: 'info',
        fields: pages[page].fields,
        thumbnail: page === 0 ? item.image : null,
        url: item.url || null,
        footer: 'Data from rfdatabase.net',
        timestamp: false,
    });

    return {
        embed,
        components: buildPagerButtons(item, page, pages.length),
    };
}
