// wiki_ask.js
// /wiki <pertanyaan> - answers questions using only the imported RFDB item data.

import { MessageFlags } from 'discord.js';
import { getAllIndexes, getKindEntry } from '../../../services/rfdbService.js';
import { generateWikiAnswer, validateAiQuestion } from '../../../services/aiService.js';
import { createEmbed } from '../../../utils/embeds.js';
import { logger } from '../../../utils/logger.js';
import { InteractionHelper } from '../../../utils/interactionHelper.js';
import { replyUserError, ErrorTypes } from '../../../utils/errorHandler.js';

const COOLDOWN_MS = 60_000;
const MAX_CONTEXT_ITEMS = 5;
const MAX_CHARS_PER_ITEM = 1500;
const MAX_ROWS_PER_SECTION = 40;

const STOPWORDS = new Set([
    'yang', 'apa', 'itu', 'ini', 'ada', 'di', 'ke', 'dari', 'untuk', 'bisa', 'gimana',
    'bagaimana', 'dimana', 'mana', 'berapa', 'kah', 'sih', 'nya', 'dong', 'ya', 'dan',
    'atau', 'the', 'what', 'where', 'how', 'is', 'are', 'of', 'to', 'in', 'for', 'can',
    'do', 'does', 'with', 'about', 'tell', 'me', 'my',
]);

const SECTION_LABELS = {
    'tablepress-boxitem': 'Contains',
    'tablepress-combinationindex': 'Obtainable From',
};

function sectionLabel(sectionId) {
    return SECTION_LABELS[sectionId] || sectionId.replace(/^tablepress-/, '').replace(/-/g, ' ');
}

function tokenize(question) {
    return [...new Set(
        String(question ?? '')
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter((word) => word.length >= 2 && !STOPWORDS.has(word))
    )];
}

/**
 * Rank index entries by how many question tokens match their name.
 */
export function findCandidateEntries(index, question, limit = MAX_CONTEXT_ITEMS) {
    const tokens = tokenize(question);
    if (tokens.length === 0) return [];

    const scored = [];
    for (const entry of index) {
        const name = String(entry.name ?? '').toLowerCase();
        if (!name) continue;

        let score = 0;
        for (const token of tokens) {
            if (name === token) score += 6;
            else if (name.startsWith(token)) score += 4;
            else if (name.split(/\s+/).some((word) => word.startsWith(token))) score += 3;
            else if (name.includes(token)) score += 1;
        }

        if (score > 0) {
            scored.push({ entry, score });
        }
    }

    return scored
        .sort((a, b) => b.score - a.score || String(a.entry.name).localeCompare(String(b.entry.name)))
        .slice(0, limit)
        .map((match) => match.entry);
}

function formatRow(row, headers) {
    return headers
        .map((header, index) => {
            const cell = row[index];
            if (!cell || header.toLowerCase() === 'image') return null;
            return cell.text || null;
        })
        .filter(Boolean)
        .join(' | ');
}

/**
 * Compact text of one item for the AI prompt, capped at MAX_CHARS_PER_ITEM.
 */
export function formatItemContext(item) {
    const label = String(item.kind ?? 'item').toUpperCase();
    const lines = [`${label}: ${item.name} (code: ${item.code})`];

    const properties = item.properties ?? {};
    if (Object.keys(properties).length > 0) {
        for (const [name, value] of Object.entries(properties)) {
            if (!value || name === 'Description') continue;
            lines.push(`${name}: ${value}`);
        }
    } else {
        if (item.type) lines.push(`Type: ${item.type}`);
        if (item.quantity) lines.push(`Quantity: ${item.quantity}`);
        if (item.trade) lines.push(`Trade: ${item.trade}`);
    }

    if (item.description) lines.push(`Description: ${item.description}`);
    if (Array.isArray(item.flags) && item.flags.length > 0) {
        lines.push(`Flags: ${item.flags.map((flag) => `${flag.label}: ${flag.value}`).join(', ')}`);
    }

    for (const section of item.sections ?? []) {
        const rows = section.rows
            .slice(0, MAX_ROWS_PER_SECTION)
            .map((row) => formatRow(row, section.headers))
            .filter(Boolean);
        if (rows.length === 0) continue;
        const more = section.rows.length > MAX_ROWS_PER_SECTION
            ? ` ... (+${section.rows.length - MAX_ROWS_PER_SECTION} more)`
            : '';
        lines.push(`${sectionLabel(section.id)} (${section.rows.length}): ${rows.join('; ')}${more}`);
    }

    if (item.url) lines.push(`Source: ${item.url}`);

    let text = '';
    for (const line of lines) {
        if (text.length + line.length + 1 > MAX_CHARS_PER_ITEM) {
            text += '\n...';
            break;
        }
        text += (text ? '\n' : '') + line;
    }

    return text;
}

function truncate(text, max) {
    const value = String(text ?? '');
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export async function handleAsk(interaction, client) {
    const question = interaction.options.getString('pertanyaan', true).trim();

    try {
        await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
    } catch (error) {
        logger.error('Failed to defer reply:', error);
        return;
    }

    try {
        const validation = validateAiQuestion(interaction.user.id, question);
        if (!validation.allowed) {
            await replyUserError(interaction, {
                type: ErrorTypes.USER_INPUT,
                message: validation.userMessage,
            }).catch(logger.error);
            return;
        }

        const cooldownKey = `wiki-ai:${interaction.user.id}`;
        const cooldownUntil = client.cooldowns?.get(cooldownKey);
        if (cooldownUntil && Date.now() < cooldownUntil) {
            const seconds = Math.ceil((cooldownUntil - Date.now()) / 1000);
            await replyUserError(interaction, {
                type: ErrorTypes.RATE_LIMIT,
                message: `Tunggu **${seconds} detik** lagi sebelum bertanya lagi.`,
            }).catch(logger.error);
            return;
        }

        const index = await getAllIndexes(client);
        if (index.length === 0) {
            await replyUserError(interaction, {
                type: ErrorTypes.CONFIGURATION,
                message: 'The RFDB item database has not been imported yet.',
            }).catch(logger.error);
            return;
        }

        const candidates = findCandidateEntries(index, question, MAX_CONTEXT_ITEMS);
        if (candidates.length === 0) {
            const embed = createEmbed({
                title: 'Wiki',
                description: `Tidak ditemukan data RFDB yang cocok dengan: **${truncate(question, 300)}**\nCoba sebutkan nama item/weapon/armor yang lebih spesifik.`,
                color: 'warning',
                footer: 'Data from rfdatabase.net',
                timestamp: false,
            });
            await InteractionHelper.safeEditReply(interaction, { embeds: [embed] }).catch(logger.error);
            return;
        }

        const items = (await Promise.all(
            candidates.map((entry) => getKindEntry(client, entry.kind, entry.code))
        )).filter(Boolean);

        if (items.length === 0) {
            await replyUserError(interaction, {
                type: ErrorTypes.DATABASE,
                message: 'Matching items were found but their details are missing. Re-run the import to fix it.',
            }).catch(logger.error);
            return;
        }

        const answer = await generateWikiAnswer({
            question,
            itemsContext: items.map(formatItemContext),
        });

        // Cooldown only starts once the question is actually answered.
        // A clarification ("did you mean X?") does not count, so the user can reply right away.
        if (answer && !/\?\s*$/.test(answer)) {
            client.cooldowns?.set(cooldownKey, Date.now() + COOLDOWN_MS);
        }

        const references = items
            .map((item) => `• [${item.name}](${item.url})`)
            .join('\n');

        if (!answer) {
            const embed = createEmbed({
                title: 'Wiki',
                description: 'AI assistant is not available right now. These items may be what you are looking for:',
                color: 'warning',
                fields: [{ name: 'Item', value: truncate(references, 1024) }],
                footer: 'Data from rfdatabase.net',
                timestamp: false,
            });
            await InteractionHelper.safeEditReply(interaction, { embeds: [embed] }).catch(logger.error);
            return;
        }

        const embed = createEmbed({
            title: 'Wiki',
            description: truncate(answer, 4096),
            color: 'info',
            fields: [{ name: 'Sumber yang dirujuk', value: truncate(references, 1024) }],
            footer: 'Data from rfdatabase.net',
            timestamp: false,
        });

        await InteractionHelper.safeEditReply(interaction, { embeds: [embed] }).catch(logger.error);
    } catch (error) {
        logger.error('Error answering wiki question:', error);
        await replyUserError(interaction, {
            type: ErrorTypes.UNKNOWN,
            message: 'An error occurred while searching the wiki. Please try again.',
        }).catch(logger.error);
    }
}
