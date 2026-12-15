import { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } from 'discord.js';
import { replyUserError, createError, ErrorTypes } from '../../utils/errorHandler.js';
import { logger } from '../../utils/logger.js';
import { getGuildConfig } from '../../services/config/guildConfig.js';
import { checkCommandPermission } from '../../utils/permissionHelper.js';

export default {
    data: new SlashCommandBuilder()
        .setName('donation')
        .setDescription('Manage the donation ticket system')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
        .addSubcommand(sub =>
            sub.setName('donation_setup')
                .setDescription('Set up the donation ticket panel and channels'))
        .addSubcommand(sub =>
            sub.setName('dashboard')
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

            if (!interaction.deferred && !interaction.replied) {
                await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            }

            if (subcommand === 'donation_setup' || subcommand === 'dashboard') {
                const { default: dashboardModule } = await import('./modules/donation_dashboard.js');
                await dashboardModule.execute(interaction, config, client);
            }
        } catch (error) {
            logger.error(`Error executing /donation ${subcommand}:`, error);
            throw createError(
                `Failed to execute /donation ${subcommand}: ${error.message}`,
                error?.type || ErrorTypes.UNKNOWN,
                `Failed to execute /donation ${subcommand}. Please try again.`,
                { command: `donation ${subcommand}` }
            );
        }
    }
};
