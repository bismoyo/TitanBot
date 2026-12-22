// Detail pager buttons: customId = wiki_item:<kind>:<code>:<page>

import { getKindEntry } from '../../../services/rfdbService.js';
import { buildItemView } from '../../../commands/Wiki/modules/itemView.js';
import { logger } from '../../../utils/logger.js';

export default {
    name: 'wiki_item',

    async execute(interaction, client, args = []) {
        const [kind, code, pageArg] = args;

        try {
            const stored = await getKindEntry(client, kind, code);
            if (!stored) {
                await interaction.update({
                    content: 'Data tidak ditemukan.',
                    embeds: [],
                    components: [],
                });
                return;
            }

            const entity = { ...stored, kind: stored.kind ?? kind };
            const { embed, components } = buildItemView(entity, Number.parseInt(pageArg, 10) || 0);
            await interaction.update({ embeds: [embed], components });
        } catch (error) {
            logger.error(`Error handling wiki pager for ${kind}:${code}:`, error);
        }
    },
};
