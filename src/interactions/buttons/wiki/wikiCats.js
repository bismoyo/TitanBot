// Category page buttons / back: customId = wiki_cats:<page>

import { getItemIndex } from '../../../services/rfdbService.js';
import { buildCategoryView } from '../../../commands/Wiki/modules/browseView.js';
import { logger } from '../../../utils/logger.js';

export default {
    name: 'wiki_cats',

    async execute(interaction, client, args = []) {
        try {
            const page = Number.parseInt(args[0], 10) || 0;
            const index = await getItemIndex(client);
            const { embed, components } = buildCategoryView(index, page);

            await interaction.update({ embeds: [embed], components });
        } catch (error) {
            logger.error('Error handling wiki category pager:', error);
        }
    },
};
