import { getColor } from '../../config/bot.js';
import { SlashCommandBuilder, PermissionFlagsBits, ChannelType, MessageFlags } from 'discord.js';
import { createEmbed, successEmbed } from '../../utils/embeds.js';
import { getGuildConfig, setGuildConfig } from '../../services/config/guildConfig.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { logger } from '../../utils/logger.js';
import { handleInteractionError, replyUserError, ErrorTypes } from '../../utils/errorHandler.js';

import donationConfig, { buildDonationPanelPayload } from './modules/donation_dashboard.js';

export default {
    data: new SlashCommandBuilder()
        .setName("donationticket")
        .setDescription("Manages the server's donation ticket system.")
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
        .addSubcommand((subcommand) =>
            subcommand
                .setName("setup")
                .setDescription(
                    "Sets up the donation ticket creation panel in a specified channel.",
                )
                .addChannelOption((option) =>
                    option
                        .setName("panel_channel")
                        .setDescription(
                            "The channel where the donation panel will be sent.",
                        )
                        .addChannelTypes(ChannelType.GuildText)
                        .setRequired(true),
                )
                .addStringOption((option) =>
                    option
                        .setName("panel_message")
                        .setDescription(
                            "The main message/description for the donation panel.",
                        )
                        .setRequired(true),
                )
                .addStringOption((option) =>
                    option
                        .setName("button_label")
                        .setDescription(
                            "The label for the donation ticket button (default: Create Donation Ticket)",
                        )
                        .setRequired(false),
                )
                .addChannelOption((option) =>
                    option
                        .setName("category")
                        .setDescription(
                            "The category where new donation tickets will be created (optional).",
                        )
                        .addChannelTypes(ChannelType.GuildCategory)
                        .setRequired(false),
                )
                .addChannelOption((option) =>
                    option
                        .setName("closed_category")
                        .setDescription(
                            "The category where closed donation tickets will be moved (optional).",
                        )
                        .addChannelTypes(ChannelType.GuildCategory)
                        .setRequired(false),
                )
                .addRoleOption((option) =>
                    option
                        .setName("staff_role")
                        .setDescription(
                            "The role that can access donation tickets (optional).",
                        )
                        .setRequired(false),
                )
                .addIntegerOption((option) =>
                    option
                        .setName("max_tickets_per_user")
                        .setDescription("Maximum number of donation tickets a user can create (default: 3)")
                        .setMinValue(1)
                        .setMaxValue(10)
                        .setRequired(false),
                )
                .addBooleanOption((option) =>
                    option
                        .setName("dm_on_close")
                        .setDescription("Send DM to user when their donation ticket is closed (default: true)")
                        .setRequired(false),
                ),
        )
        .addSubcommand((subcommand) =>
            subcommand
                .setName("dashboard")
                .setDescription("Open the interactive donation ticket system dashboard"),
        ),
    category: "ticket",

    async execute(interaction, config, client) {
        const deferred = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
        if (!deferred) {
            return;
        }

        if (
            !interaction.member.permissions.has(
                PermissionFlagsBits.ManageChannels,
            )
        ) {
            logger.warn('Donation ticket command permission denied', {
                userId: interaction.user.id,
                guildId: interaction.guildId,
                commandName: 'donationticket'
            });
            return await replyUserError(interaction, { type: ErrorTypes.PERMISSION, message: 'You need the `Manage Channels` permission for this action.' });
        }

        const subcommand = interaction.options.getSubcommand();

        if (subcommand === "dashboard") {
            return donationConfig.execute(interaction, config, client);
        }

        if (subcommand === "setup") {
            const existingConfig = await getGuildConfig(client, interaction.guildId);
            if (existingConfig?.donationPanelChannelId) {
                return await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: `This server already has a donation ticket system set up (panel in <#${existingConfig.donationPanelChannelId}>).\n\nUse \`/donationticket dashboard\` to edit or update the existing setup, or select **Delete System** from the dashboard to remove it and start fresh.` });
            }

            const panelChannel = interaction.options.getChannel("panel_channel");
            const categoryChannel = interaction.options.getChannel("category");
            const closedCategoryChannel = interaction.options.getChannel("closed_category");
            const staffRole = interaction.options.getRole("staff_role");
            const panelMessage = interaction.options.getString("panel_message") || "Click the button below to create a donation ticket.";
            const buttonLabel = interaction.options.getString("button_label") || "Create Donation Ticket";
            const maxTicketsPerUser = interaction.options.getInteger("max_tickets_per_user") || 3;
            const dmOnClose = interaction.options.getBoolean("dm_on_close") !== false;

            try {
                const sentPanel = await panelChannel.send(
                    buildDonationPanelPayload({
                        donationPanelMessage: panelMessage,
                        donationButtonLabel: buttonLabel,
                    }, interaction.guild, client),
                );

                if (client.db && interaction.guildId) {
                    const currentConfig = existingConfig;
                    currentConfig.donationCategoryId = categoryChannel ? categoryChannel.id : null;
                    currentConfig.donationClosedCategoryId = closedCategoryChannel ? closedCategoryChannel.id : null;
                    currentConfig.donationStaffRoleId = staffRole ? staffRole.id : null;
                    currentConfig.donationPanelChannelId = panelChannel.id;
                    currentConfig.donationPanelMessageId = sentPanel?.id || null;
                    currentConfig.donationPanelMessage = panelMessage;
                    currentConfig.donationButtonLabel = buttonLabel;
                    currentConfig.maxDonationsPerUser = maxTicketsPerUser;
                    currentConfig.donationDmOnClose = dmOnClose;

                    await setGuildConfig(client, interaction.guildId, currentConfig);
                    logger.info('Donation ticket configuration saved', {
                        guildId: interaction.guildId,
                        categoryId: categoryChannel?.id,
                        closedCategoryId: closedCategoryChannel?.id,
                        staffRoleId: staffRole?.id,
                        maxTickets: maxTicketsPerUser,
                        dmOnClose: dmOnClose,
                    });
                } else {
                    logger.error('Donation ticket setup: database unavailable, panel sent but configuration was NOT saved', {
                        guildId: interaction.guildId,
                    });
                }

                let successMessage = `The donation ticket creation panel has been sent to ${panelChannel}.`;

                if (categoryChannel) {
                    successMessage += ` New donation tickets will be created in the **${categoryChannel.name}** category.`;
                } else {
                    successMessage += ' New donation tickets will be created in a new "Donations" category.';
                }

                if (closedCategoryChannel) {
                    successMessage += ` Closed donation tickets will be moved to **${closedCategoryChannel.name}**.`;
                }

                if (staffRole) {
                    successMessage += ` **${staffRole.name}** role will have access to donation tickets.`;
                }

                successMessage += `\n\n**Max Donation Tickets Per User:** ${maxTicketsPerUser}\n**DM on Close:** ${dmOnClose ? 'Enabled' : 'Disabled'}`;

                await InteractionHelper.safeEditReply(interaction, {
                    embeds: [
                        successEmbed(
                            "Donation Panel Set Up",
                            successMessage,
                        ),
                    ],
                });

            } catch (error) {
                logger.error('Donation ticket setup error', {
                    error: error.message,
                    stack: error.stack,
                    userId: interaction.user.id,
                    guildId: interaction.guildId,
                    commandName: 'donationticket_setup'
                });
                if (interaction.deferred || interaction.replied) {
                    await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Could not send the donation panel or save configuration. Check the bot\'s permissions and database connection.' }).catch(() => {});
                } else {
                    await handleInteractionError(interaction, error, {
                        commandName: 'donationticket_setup',
                        source: 'donationticket_setup_command'
                    });
                }
            }
        }
    }
};
