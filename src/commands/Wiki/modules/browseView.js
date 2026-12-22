// browseView.js
// Builds the Discord "dashboard" views for browsing RFDB items by category.

import { ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder } from 'discord.js';
import { createEmbed } from '../../../utils/embeds.js';
import { getCategorySummary, getItemsByCategory } from '../../../services/rfdbService.js';

const PAGE_SIZE = 25;

function truncate(text, max = 100) {
    const value = String(text ?? '');
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function clampPage(pageIndex, totalPages) {
    const page = Number(pageIndex) || 0;
    return Math.min(Math.max(0, page), Math.max(0, totalPages - 1));
}

function buildPagerRow(prevId, nextId, page, totalPages, backId = null) {
    const buttons = [];

    if (backId) {
        buttons.push(
            new ButtonBuilder().setCustomId(backId).setLabel('Back').setStyle(ButtonStyle.Primary),
        );
    }

    if (totalPages > 1) {
        buttons.push(
            new ButtonBuilder()
                .setCustomId(prevId)
                .setLabel('Previous')
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(page <= 0),
            new ButtonBuilder()
                .setCustomId(nextId)
                .setLabel('Next')
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(page >= totalPages - 1),
        );
    }

    return buttons.length > 0 ? new ActionRowBuilder().addComponents(...buttons) : null;
}

export function buildCategoryView(index, pageIndex = 0) {
    const categories = getCategorySummary(index);
    const totalPages = Math.max(1, Math.ceil(categories.length / PAGE_SIZE));
    const page = clampPage(pageIndex, totalPages);
    const slice = categories.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

    const embed = createEmbed({
        title: `Items${totalPages > 1 ? ` (${page + 1}/${totalPages})` : ''}`,
        description: `Pilih kategori lewat menu di bawah.\nTotal **${categories.length}** kategori, **${index.length}** item.`,
        color: 'info',
        footer: 'Data from rfdatabase.net',
        timestamp: false,
    });

    const select = new StringSelectMenuBuilder()
        .setCustomId(`wiki_category:${page}`)
        .setPlaceholder('Pilih kategori...')
        .addOptions(
            slice.map((entry) => ({
                label: truncate(entry.category),
                value: entry.category,
                description: truncate(`${entry.count} item`, 100),
            }))
        );

    const components = [new ActionRowBuilder().addComponents(select)];
    const pager = buildPagerRow(`wiki_cats:${page - 1}`, `wiki_cats:${page + 1}`, page, totalPages);
    if (pager) components.push(pager);

    return { embed, components };
}

export function buildItemListView(index, category, pageIndex = 0) {
    const items = getItemsByCategory(index, category)
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    const totalPages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
    const page = clampPage(pageIndex, totalPages);
    const slice = items.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
    const encodedCategory = encodeURIComponent(category);

    const embed = createEmbed({
        title: `${truncate(category, 200)} - Items${totalPages > 1 ? ` (${page + 1}/${totalPages})` : ''}`,
        description: `**${items.length}** item di kategori ini.\nPilih item lewat menu di bawah untuk melihat detailnya.`,
        color: 'info',
        footer: 'Data from rfdatabase.net',
        timestamp: false,
    });

    const select = new StringSelectMenuBuilder()
        .setCustomId(`wiki_item_pick:${encodedCategory}:${page}`)
        .setPlaceholder('Pilih item untuk detail...')
        .addOptions(
            slice.map((entry) => ({
                label: truncate(entry.name),
                value: entry.code,
                description: entry.category ? truncate(entry.category, 100) : undefined,
            }))
        );

    const components = [new ActionRowBuilder().addComponents(select)];
    const pager = buildPagerRow(
        `wiki_items_page:${encodedCategory}:${page - 1}`,
        `wiki_items_page:${encodedCategory}:${page + 1}`,
        page,
        totalPages,
        'wiki_cats:0',
    );
    if (pager) components.push(pager);

    return { embed, components };
}
