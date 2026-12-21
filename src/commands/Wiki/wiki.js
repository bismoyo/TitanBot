import { SlashCommandBuilder } from 'discord.js';
import { getItemIndex, searchItems } from '../../services/rfdbService.js';
import { handleItem } from './modules/wiki_item.js';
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
        ),

    async autocomplete(interaction, client) {
        try {
            const focused = interaction.options.getFocused();
            const index = await getItemIndex(client);
            const matches = searchItems(index, focused, 25);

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
            default:
                await replyUserError(interaction, { type: ErrorTypes.VALIDATION, message: 'Unknown subcommand.' });
        }
    },
};
