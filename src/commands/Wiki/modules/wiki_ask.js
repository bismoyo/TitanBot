// wiki_ask.js
// /wiki <pertanyaan> - looks up RFDB entities (item, weapon, armor, ...) from the imported database.
// No AI: exact/strong matches show the detail card, partial matches show a candidate picker.

import { ActionRowBuilder, MessageFlags, StringSelectMenuBuilder } from 'discord.js';
import { getAllIndexes, getKindEntry } from '../../../services/rfdbService.js';
import { buildItemView } from './itemView.js';
import { createEmbed } from '../../../utils/embeds.js';
import { logger } from '../../../utils/logger.js';
import { InteractionHelper } from '../../../utils/interactionHelper.js';
import { replyUserError, ErrorTypes } from '../../../utils/errorHandler.js';

export const MAX_CANDIDATES = 5;

const KIND_LABELS = {
    item: 'Item',
    weapon: 'Weapon',
    armor: 'Armor',
    monster: 'Monster',
};

const STOPWORDS = new Set([
    'yang', 'apa', 'itu', 'ini', 'ada', 'di', 'ke', 'dari', 'untuk', 'bisa', 'gimana',
    'bagaimana', 'dimana', 'mana', 'berapa', 'kah', 'sih', 'nya', 'dong', 'ya', 'dan',
    'atau', 'the', 'what', 'where', 'how', 'is', 'are', 'of', 'to', 'in', 'for', 'can',
    'do', 'does', 'with', 'about', 'tell', 'me', 'my',
]);

function truncate(text, max) {
    const value = String(text ?? '');
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export function tokenize(question) {
    return [...new Set(
        String(question ?? '')
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter((word) => word.length >= 2 && !STOPWORDS.has(word))
    )];
}

export function scoreEntries(index, question) {
    const tokens = tokenize(question);
    if (tokens.length === 0) return [];

    const scored = [];
    for (const entry of index) {
        const name = String(entry.name ?? '').toLowerCase();
        if (!name) continue;

        const words = name.split(/\s+/);
        const matched = new Set();
        let score = 0;

        for (const token of tokens) {
            if (name === token) score += 6;
            else if (name.startsWith(token)) score += 4;
            else if (words.some((word) => word.startsWith(token))) score += 3;
            else if (name.includes(token)) score += 1;
            else continue;
            matched.add(token);
        }

        if (score > 0) {
            scored.push({ entry, score, matched });
        }
    }

    return scored.sort((a, b) =>
        b.score - a.score
        || b.matched.size - a.matched.size
        || String(a.entry.name).localeCompare(String(b.entry.name))
    );
}

/**
 * The best matching index entries for a question, ranked.
 */
export function findCandidateEntries(index, question, limit = MAX_CANDIDATES) {
    return scoreEntries(index, question).slice(0, limit).map((match) => match.entry);
}

/**
 * Decide what /wiki should show for a question.
 * - `card`       when one entry clearly matches (exact name, exact name word, or unique full coverage)
 * - `candidates` when there are partial matches to choose from
 * - `not_found`  when nothing matches
 */
export function resolveWikiMatch(index, question) {
    const scored = scoreEntries(index, question);
    if (scored.length === 0) {
        return { type: 'not_found', entry: null, candidates: [] };
    }

    const effectiveTokens = new Set();
    for (const match of scored) {
        for (const token of match.matched) effectiveTokens.add(token);
    }

    const top = scored[0];
    const topName = String(top.entry.name).trim().toLowerCase();
    const exactMatch = topName === String(question).trim().toLowerCase();
    const exactTokenMatch = tokenize(question).some((token) => token === topName);
    const topCoversAll = top.matched.size === effectiveTokens.size;
    const fullCoverageCount = scored.filter((match) => match.matched.size === effectiveTokens.size).length;
    const isStrongMatch = exactMatch || exactTokenMatch || (topCoversAll && fullCoverageCount === 1);

    const candidates = scored.slice(0, MAX_CANDIDATES).map((match) => match.entry);

    return isStrongMatch
        ? { type: 'card', entry: top.entry, candidates }
        : { type: 'candidates', entry: null, candidates };
}

function buildNotFoundEmbed(question) {
    return createEmbed({
        title: 'Wiki',
        description: `Tidak ditemukan item, weapon, armor, atau monster yang cocok dengan: **${truncate(question, 300)}**\nCoba sebutkan namanya lebih spesifik.`,
        color: 'warning',
        footer: 'Data from rfdatabase.net',
        timestamp: false,
    });
}

function buildCandidateView(question, candidates) {
    const embed = createEmbed({
        title: 'Wiki',
        description: `Tidak ada yang cocok persis dengan: **${truncate(question, 300)}**\nMungkin maksudmu salah satu dari ini?`,
        color: 'info',
        fields: [
            {
                name: 'Kandidat',
                value: truncate(
                    candidates
                        .map((entry) => `• [${entry.name}](${entry.url}) — ${KIND_LABELS[entry.kind] ?? 'Item'}`)
                        .join('\n'),
                    1024,
                ),
            },
        ],
        footer: 'Data from rfdatabase.net',
        timestamp: false,
    });

    const select = new StringSelectMenuBuilder()
        .setCustomId('wiki_pick')
        .setPlaceholder('Pilih untuk melihat detail...')
        .addOptions(
            candidates.map((entry) => ({
                label: truncate(entry.name, 100),
                value: `${entry.kind}|${entry.code}`,
                description: truncate(`${KIND_LABELS[entry.kind] ?? 'Item'}${entry.category ? ` - ${entry.category}` : ''}`, 100),
            }))
        );

    const components = [new ActionRowBuilder().addComponents(select)];
    return { embed, components };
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
        const index = await getAllIndexes(client);
        if (index.length === 0) {
            await replyUserError(interaction, {
                type: ErrorTypes.CONFIGURATION,
                message: 'The RFDB database has not been imported yet.',
            }).catch(logger.error);
            return;
        }

        const match = resolveWikiMatch(index, question);

        if (match.type === 'not_found') {
            await InteractionHelper.safeEditReply(interaction, {
                embeds: [buildNotFoundEmbed(question)],
            }).catch(logger.error);
            return;
        }

        if (match.type === 'card') {
            const stored = await getKindEntry(client, match.entry.kind, match.entry.code);
            if (!stored) {
                await replyUserError(interaction, {
                    type: ErrorTypes.DATABASE,
                    message: `Data untuk **${match.entry.name}** belum lengkap di database.`,
                }).catch(logger.error);
                return;
            }

            const entity = { ...stored, kind: stored.kind ?? match.entry.kind };
            const { embed, components } = buildItemView(entity, 0);
            await InteractionHelper.safeEditReply(interaction, { embeds: [embed], components }).catch(logger.error);
            return;
        }

        const { embed, components } = buildCandidateView(question, match.candidates);
        await InteractionHelper.safeEditReply(interaction, { embeds: [embed], components }).catch(logger.error);
    } catch (error) {
        logger.error('Error searching the RFDB wiki:', error);
        await replyUserError(interaction, {
            type: ErrorTypes.UNKNOWN,
            message: 'An error occurred while searching the wiki. Please try again.',
        }).catch(logger.error);
    }
}
