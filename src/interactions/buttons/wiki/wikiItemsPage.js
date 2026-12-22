// Item list page buttons: customId = wiki_items_page:<encodedCategory>:<page>

import { getItemIndex } from '../../../services/rfdbService.js';
import { buildItemListView } from '../../../commands/Wiki/modules/browseView.js';
import { logger } from '../../../utils/logger.js';

export default {
    name: 'wiki_items_page',

    async execute(interaction, client, args = []) {
        try {
            const [encodedCategory, pageArg] = args;
            const category = decodeURIComponent(encodedCategory ?? '');
            const page = Number.parseInt(pageArg, 10) || 0;

            const index = await getItemIndex(client);
            const { embed, components } = buildItemListView(index, category, page);

            await interaction.update({ embeds: [embed], components });
        } catch (error) {
            logger.error('Error handling wiki item pager:', error);
        }
    },
};
