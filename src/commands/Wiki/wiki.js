import { SlashCommandBuilder } from 'discord.js';
import { getItemIndex, getCategorySummary, searchItems } from '../../services/rfdbService.js';
import { handleItem } from './modules/wiki_item.js';
import { handleItems } from './modules/wiki_items.js';
import { logger } from '../../utils/logger.js';
import { replyUserError, ErrorTypes } from '../../utils/errorHandler.js';

function truncateChoice(text, max = 100) {
    const value = String(text ?? '');
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export default {
    data: new SlashCommandBuilder()
        .setName('wiki')
        .setDescription('Look up RF Online item information from the server wiki')
        .addSubcommand(subcommand =>
            subcommand
                .setName('item')
                .setDescription('Show details for an RF item')
                .addStringOption(option =>
                    option
                        .setName('name')
                        .setDescription('Item name (type to search)')
                        .setRequired(true)
                        .setAutocomplete(true)
                )
                .addStringOption(option =>
                    option
                        .setName('category')
                        .setDescription('Filter by item category (optional)')
                        .setRequired(false)
                        .setAutocomplete(true)
                )
        )
        .addSubcommand(subcommand =>
            subcommand
                .setName('items')
                .setDescription('Browse items by category')
        ),

    async autocomplete(interaction, client) {
        try {
            const focused = interaction.options.getFocused(true);
            const index = await getItemIndex(client);
            const typed = String(focused.value ?? '').toLowerCase();

            if (focused.name === 'category') {
                const categories = getCategorySummary(index)
                    .filter((entry) => entry.category.toLowerCase().includes(typed))
                    .slice(0, 25);

                await interaction.respond(
                    categories.map((entry) => ({
                        name: truncateChoice(`${entry.category} (${entry.count})`),
                        value: entry.category,
                    }))
                );
                return;
            }

            const matches = searchItems(index, focused.value, 25);

            await interaction.respond(
                matches.map((entry) => ({
                    name: truncateChoice(entry.category ? `${entry.name} - ${entry.category}` : entry.name),
                    value: entry.code,
                }))
            );
        } catch (error) {
            logger.error('Error in wiki autocomplete:', error);
            await interaction.respond([]).catch(() => {});
        }
    },

    async execute(interaction, guildConfig, client) {
        const subcommand = interaction.options.getSubcommand();

        switch (subcommand) {
            case 'item':
                await handleItem(interaction, client);
                break;
            case 'items':
                await handleItems(interaction, client);
                break;
            default:
                await replyUserError(interaction, { type: ErrorTypes.VALIDATION, message: 'Unknown subcommand.' });
        }
    },
};
