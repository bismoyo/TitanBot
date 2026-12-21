// wiki_item.js

import { MessageFlags } from 'discord.js';
import { getItem, getItemIndex, searchItems } from '../../../services/rfdbService.js';
import { buildItemView } from './itemView.js';
import { logger } from '../../../utils/logger.js';
import { InteractionHelper } from '../../../utils/interactionHelper.js';
import { replyUserError, ErrorTypes } from '../../../utils/errorHandler.js';

export async function handleItem(interaction, client) {
    const input = interaction.options.getString('name', true).trim();

    try {
        await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
    } catch (error) {
        logger.error('Failed to defer reply:', error);
        return;
    }

    try {
        const index = await getItemIndex(client);

        if (index.length === 0) {
            await replyUserError(interaction, {
                type: ErrorTypes.CONFIGURATION,
                message: 'The RFDB item database has not been imported yet.',
            }).catch(logger.error);
            return;
        }

        let code = null;
        if (index.some((entry) => entry.code === input)) {
            code = input;
        } else {
            const [bestMatch] = searchItems(index, input, 1);
            code = bestMatch?.code ?? null;
        }

        if (!code) {
            await replyUserError(interaction, {
                type: ErrorTypes.USER_INPUT,
                message: `No item found for **${input}**. Try a different name.`,
            }).catch(logger.error);
            return;
        }

        const item = await getItem(client, code);
        if (!item) {
            await replyUserError(interaction, {
                type: ErrorTypes.DATABASE,
                message: `Item **${code}** is listed but its details are missing. Re-run the import to fix it.`,
            }).catch(logger.error);
            return;
        }

        const { embed, components } = buildItemView(item, 0);
        await InteractionHelper.safeEditReply(interaction, { embeds: [embed], components }).catch(logger.error);
    } catch (error) {
        logger.error('Error showing RFDB item:', error);
        await replyUserError(interaction, {
            type: ErrorTypes.UNKNOWN,
            message: 'An error occurred while fetching the item. Please try again.',
        }).catch(logger.error);
    }
}
