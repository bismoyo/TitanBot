// Category select menu: customId = wiki_category:<page>

import { getItemIndex } from '../../../services/rfdbService.js';
import { buildItemListView } from '../../../commands/Wiki/modules/browseView.js';
import { logger } from '../../../utils/logger.js';
import { MessageFlags } from 'discord.js';

export default {
    name: 'wiki_category',

    async execute(interaction, client) {
        try {
            const category = interaction.values[0];
            const index = await getItemIndex(client);
            const { embed, components } = buildItemListView(index, category, 0);

            await interaction.update({ embeds: [embed], components });
        } catch (error) {
            logger.error('Error handling wiki category select:', error);
            await interaction.reply({
                content: 'Could not load that category. Please try again.',
                flags: MessageFlags.Ephemeral,
            }).catch(() => {});
        }
    },
};
