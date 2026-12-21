// wiki_item pager buttons: customId = wiki_item:<code>:<page>

import { getItem } from '../../../services/rfdbService.js';
import { buildItemView } from '../../../commands/Wiki/modules/itemView.js';
import { logger } from '../../../utils/logger.js';
import { MessageFlags } from 'discord.js';

export default {
    name: 'wiki_item',

    async execute(interaction, client, args = []) {
        const [code, pageArg] = args;

        try {
            const item = await getItem(client, code);
            if (!item) {
                await interaction.update({
                    content: 'This item is no longer available.',
                    embeds: [],
                    components: [],
                });
                return;
            }

            const { embed, components } = buildItemView(item, Number.parseInt(pageArg, 10) || 0);
            await interaction.update({ embeds: [embed], components });
        } catch (error) {
            logger.error(`Error handling wiki pager for ${code}:`, error);
            await interaction.reply({
                content: 'Could not load that page. Please try again.',
                flags: MessageFlags.Ephemeral,
            }).catch(() => {});
        }
    },
};
