import { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } from 'discord.js';
import { replyUserError, handleCommandError, ErrorTypes } from '../../utils/errorHandler.js';
import { logger } from '../../utils/logger.js';
import { getGuildConfig } from '../../services/config/guildConfig.js';
import { checkCommandPermission } from '../../utils/permissionHelper.js';

export default {
    data: new SlashCommandBuilder()
        .setName('donationticket')
        .setDescription('Configure and manage the donation ticket system')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
        .addSubcommand(sub =>
            sub.setName('donation_setup')
                .setDescription('Set up the donation ticket panel and channels')
                .addChannelOption(option =>
                    option.setName('channel')
                        .setDescription('Channel where the donation ticket panel will be posted')
                        .setRequired(true))
                .addRoleOption(option =>
                    option.setName('staff_role')
                        .setDescription('Role that can manage donation tickets')
                        .setRequired(true))
                .addChannelOption(option =>
                    option.setName('open_category')
                        .setDescription('Category for open donation tickets')
                        .setRequired(false))
                .addChannelOption(option =>
                    option.setName('closed_category')
                        .setDescription('Category for closed donation tickets')
                        .setRequired(false))
                .addIntegerOption(option =>
                    option.setName('max_tickets')
                        .setDescription('Maximum open donation tickets per user (1-10)')
                        .setMinValue(1)
                        .setMaxValue(10)
                        .setRequired(false)))
        .addSubcommand(sub =>
            sub.setName('donation_dashboard')
                .setDescription('Open the interactive donation ticket configuration dashboard')),

    async execute(interaction) {
        const subcommand = interaction.options.getSubcommand();

        try {
            const client = interaction.client;
            const guildId = interaction.guild.id;
            const config = await getGuildConfig(client, guildId);

            const hasPermission = await checkCommandPermission(
                interaction,
                config,
                ['ManageChannels', 'Administrator']
            );

            if (!hasPermission) {
                await replyUserError(interaction, {
                    type: ErrorTypes.PERMISSION,
                    message: 'You need **Manage Channels** or **Administrator** permission to use donation ticket configuration commands.'
                });
                return;
            }

            if (subcommand === 'donation_setup') {
                const { default: setupModule } = await import('./modules/donation_setup.js');
                await setupModule.execute(interaction, config, client);
            } else if (subcommand === 'donation_dashboard') {
                const { default: dashboardModule } = await import('./modules/donation_dashboard.js');
                await dashboardModule.execute(interaction, config, client);
            }
        } catch (error) {
            logger.error(`Error executing /donationticket ${subcommand}:`, error);
            await handleCommandError(interaction, error, {
                commandName: `donationticket ${subcommand}`,
                userId: interaction.user.id,
                guildId: interaction.guildId
            });
        }
    }
};
