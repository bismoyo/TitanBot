// Item select menu: customId = wiki_item_pick:<encodedCategory>:<page>

import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from 'discord.js';
import { getItem } from '../../../services/rfdbService.js';
import { buildItemView } from '../../../commands/Wiki/modules/itemView.js';
import { logger } from '../../../utils/logger.js';

export default {
    name: 'wiki_item_pick',

    async execute(interaction, client) {
        try {
            const code = interaction.values[0];
            const item = await getItem(client, code);

            if (!item) {
                await interaction.update({
                    content: 'That item is no longer available.',
                    embeds: [],
                    components: [],
                });
                return;
            }

            const { embed, components } = buildItemView(item, 0);
            const backRow = new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId('wiki_cats:0')
                    .setLabel('Back')
                    .setStyle(ButtonStyle.Primary),
            );

            await interaction.update({ embeds: [embed], components: [...components, backRow] });
        } catch (error) {
            logger.error('Error handling wiki item select:', error);
            await interaction.reply({
                content: 'Could not load that item. Please try again.',
                flags: MessageFlags.Ephemeral,
            }).catch(() => {});
        }
    },
};
