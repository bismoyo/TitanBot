// Candidate picker: customId = wiki_pick, value = <kind>|<code>

import { MessageFlags } from 'discord.js';
import { getKindEntry } from '../../../services/rfdbService.js';
import { buildItemView } from '../../../commands/Wiki/modules/itemView.js';
import { logger } from '../../../utils/logger.js';

export default {
    name: 'wiki_pick',

    async execute(interaction, client) {
        try {
            const value = interaction.values?.[0] ?? '';
            const [kind, ...rest] = value.split('|');
            const code = rest.join('|');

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
            const { embed, components } = buildItemView(entity, 0);
            await interaction.update({ embeds: [embed], components });
        } catch (error) {
            logger.error('Error handling wiki candidate pick:', error);
            await interaction.reply({
                content: 'Could not load that entry. Please try again.',
                flags: MessageFlags.Ephemeral,
            }).catch(() => {});
        }
    },
};
