import { SlashCommandBuilder, PermissionFlagsBits, ChannelType } from 'discord.js';
import { successEmbed } from '../../utils/embeds.js';
import { logEvent } from '../../utils/moderation.js';
import { logger } from '../../utils/logger.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { replyUserError, ErrorTypes } from '../../utils/errorHandler.js';

export default {
    data: new SlashCommandBuilder()
        .setName("unlock")
        .setDescription(
            "Unlocks the current channel (allows @everyone to send messages again).",
        )
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),
    category: "moderation",

    async execute(interaction, config, client) {
        const deferSuccess = await InteractionHelper.safeDefer(interaction);
        if (!deferSuccess) {
            logger.warn(`Unlock interaction defer failed`, {
                userId: interaction.user.id,
                guildId: interaction.guildId,
                commandName: 'unlock'
            });
            return;
        }

        const channel = interaction.channel;
        const everyoneRole = interaction.guild.roles.everyone;

        try {
            if (
                !channel ||
                (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement)
            ) {
                return await replyUserError(interaction, {
                    type: ErrorTypes.UNKNOWN,
                    message: 'This command can only be used in a server text or announcement channel.',
                });
            }

            const currentPermissions = channel.permissionsFor(everyoneRole);
            if (currentPermissions?.has(PermissionFlagsBits.SendMessages) === true) {
                return await replyUserError(interaction, {
                    type: ErrorTypes.UNKNOWN,
                    message: `${channel} is not locked (everyone can already send messages).`,
                });
            }

            await channel.permissionOverwrites.edit(
                everyoneRole,
                { SendMessages: null },
                { reason: `Channel unlocked by ${interaction.user.tag}` },
            );

            await logEvent({
                client,
                guild: interaction.guild,
                event: {
                    action: "Channel Unlocked",
                    target: channel.toString(),
                    executor: `${interaction.user.tag} (${interaction.user.id})`,
                    metadata: {
                        channelId: channel.id,
                        category: channel.parent?.name || 'None',
                    },
                },
            });

            await InteractionHelper.safeEditReply(interaction, {
                embeds: [
                    successEmbed(
                        `🔓 **Channel Unlocked**`,
                        `${channel} is now unlocked. You may speak now.`,
                    ),
                ],
            });
        } catch (error) {
            logger.error('Unlock command error:', error);
            await replyUserError(interaction, {
                type: ErrorTypes.PERMISSION,
                message: "An unexpected error occurred while trying to unlock the channel. Check my permissions (I need 'Manage Channels').",
            });
        }
    },
};
