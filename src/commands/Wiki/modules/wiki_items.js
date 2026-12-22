// wiki_items.js

import { MessageFlags } from 'discord.js';
import { getItemIndex } from '../../../services/rfdbService.js';
import { buildCategoryView } from './browseView.js';
import { logger } from '../../../utils/logger.js';
import { InteractionHelper } from '../../../utils/interactionHelper.js';
import { replyUserError, ErrorTypes } from '../../../utils/errorHandler.js';

export async function handleItems(interaction, client) {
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

        const { embed, components } = buildCategoryView(index, 0);
        await InteractionHelper.safeEditReply(interaction, { embeds: [embed], components }).catch(logger.error);
    } catch (error) {
        logger.error('Error showing item browser:', error);
        await replyUserError(interaction, {
            type: ErrorTypes.UNKNOWN,
            message: 'An error occurred while loading the item browser. Please try again.',
        }).catch(logger.error);
    }
}
