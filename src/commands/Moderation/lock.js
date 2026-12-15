import { SlashCommandBuilder, PermissionFlagsBits, ChannelType } from 'discord.js';
import { successEmbed } from '../../utils/embeds.js';
import { logEvent } from '../../utils/moderation.js';
import { logger } from '../../utils/logger.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { replyUserError, ErrorTypes } from '../../utils/errorHandler.js';

function isSupportedLockChannel(channel) {
    return (
        Boolean(channel) &&
        (channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement)
    );
}

export default {
    data: new SlashCommandBuilder()
        .setName('lock')
        .setDescription('Enable or disable channel lock for @everyone')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
        .addSubcommand(sub =>
            sub
                .setName('enable')
                .setDescription('Lock the current channel (prevents @everyone from sending messages)')
                .addStringOption(opt =>
                    opt
                        .setName('reason')
                        .setDescription('Optional reason for locking the channel')
                        .setRequired(false)
                )
        )
        .addSubcommand(sub =>
            sub
                .setName('disable')
                .setDescription('Unlock the current channel (restores @everyone send messages permission)')
                .addStringOption(opt =>
                    opt
                        .setName('reason')
                        .setDescription('Optional reason for unlocking the channel')
                        .setRequired(false)
                )
        ),
    category: 'moderation',

    async execute(interaction, config, client) {
        const deferSuccess = await InteractionHelper.safeDefer(interaction);
        if (!deferSuccess) {
            logger.warn('Lock interaction defer failed', {
                userId: interaction.user.id,
                guildId: interaction.guildId,
                commandName: 'lock',
            });
            return;
        }

        const subcommand = interaction.options.getSubcommand();
        const reasonInput = (interaction.options.getString('reason') || '').trim();
        const channel = interaction.channel;
        const everyoneRole = interaction.guild?.roles?.everyone;

        try {
            if (!isSupportedLockChannel(channel) || !everyoneRole) {
                return await replyUserError(interaction, {
                    type: ErrorTypes.UNKNOWN,
                    message: 'This command can only be used in a server text or announcement channel.',
                });
            }

            const currentPermissions = channel.permissionsFor(everyoneRole);
            const canEveryoneSend = currentPermissions?.has(PermissionFlagsBits.SendMessages) === true;

            if (subcommand === 'enable') {
                if (!canEveryoneSend) {
                    return await replyUserError(interaction, {
                        type: ErrorTypes.UNKNOWN,
                        message: `${channel} is already locked.`,
                    });
                }

                const auditReason = reasonInput
                    ? `Channel locked by ${interaction.user.tag}: ${reasonInput}`
                    : `Channel locked by ${interaction.user.tag}`;

                await channel.permissionOverwrites.edit(
                    everyoneRole,
                    { SendMessages: false },
                    { reason: auditReason }
                );

                await logEvent({
                    client,
                    guild: interaction.guild,
                    event: {
                        action: 'Channel Locked',
                        target: channel.toString(),
                        executor: `${interaction.user.tag} (${interaction.user.id})`,
                        metadata: {
                            channelId: channel.id,
                            category: channel.parent?.name || 'None',
                            moderatorId: interaction.user.id,
                            reason: reasonInput || 'None',
                        },
                    },
                });

                await InteractionHelper.safeEditReply(interaction, {
                    embeds: [
                        successEmbed(
                            '🔒 **Channel Lock Enabled**',
                            `${channel} is now locked.${reasonInput ? `\n**Reason:** ${reasonInput}` : ''}`
                        ),
                    ],
                });
                return;
            }

            if (canEveryoneSend) {
                return await replyUserError(interaction, {
                    type: ErrorTypes.UNKNOWN,
                    message: `${channel} is not locked (everyone can already send messages).`,
                });
            }

            const auditReason = reasonInput
                ? `Channel unlocked by ${interaction.user.tag}: ${reasonInput}`
                : `Channel unlocked by ${interaction.user.tag}`;

            await channel.permissionOverwrites.edit(
                everyoneRole,
                { SendMessages: null },
                { reason: auditReason }
            );

            await logEvent({
                client,
                guild: interaction.guild,
                event: {
                    action: 'Channel Unlocked',
                    target: channel.toString(),
                    executor: `${interaction.user.tag} (${interaction.user.id})`,
                    metadata: {
                        channelId: channel.id,
                        category: channel.parent?.name || 'None',
                        moderatorId: interaction.user.id,
                        reason: reasonInput || 'None',
                    },
                },
            });

            await InteractionHelper.safeEditReply(interaction, {
                embeds: [
                    successEmbed(
                        '🔓 **Channel Lock Disabled**',
                        `${channel} is now unlocked.${reasonInput ? `\n**Reason:** ${reasonInput}` : ''}`
                    ),
                ],
            });
        } catch (error) {
            logger.error('Lock subcommand error:', error);
            await replyUserError(interaction, {
                type: ErrorTypes.PERMISSION,
                message: "An unexpected error occurred while updating the channel lock. Check my permissions (I need 'Manage Channels').",
            });
        }
    },
};
