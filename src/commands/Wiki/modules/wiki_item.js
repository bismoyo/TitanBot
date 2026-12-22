// wiki_item.js

import { MessageFlags } from 'discord.js';
import { getItemsByCategory, getItem, getItemIndex, searchItems } from '../../../services/rfdbService.js';
import { buildItemView } from './itemView.js';
import { logger } from '../../../utils/logger.js';
import { InteractionHelper } from '../../../utils/interactionHelper.js';
import { replyUserError, ErrorTypes } from '../../../utils/errorHandler.js';

export async function handleItem(interaction, client) {
    const input = interaction.options.getString('name', true).trim();
    const category = interaction.options.getString('category', false)?.trim() || null;

    try {
        await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
    } catch (error) {
        logger.error('Failed to defer reply:', error);
        return;
    }

    try {
        const fullIndex = await getItemIndex(client);

        if (fullIndex.length === 0) {
            await replyUserError(interaction, {
                type: ErrorTypes.CONFIGURATION,
                message: 'The RFDB item database has not been imported yet.',
            }).catch(logger.error);
            return;
        }

        const index = category ? getItemsByCategory(fullIndex, category) : fullIndex;

        if (index.length === 0) {
            await replyUserError(interaction, {
                type: ErrorTypes.USER_INPUT,
                message: `No items found in category **${category}**.`,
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
                message: `No item found for **${input}**${category ? ` in category **${category}**` : ''}. Try a different name.`,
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
