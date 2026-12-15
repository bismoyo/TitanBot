import { getColor } from '../../../config/bot.js';
import {
    ActionRowBuilder,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    RoleSelectMenuBuilder,
    ChannelSelectMenuBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelType,
    MessageFlags,
    ComponentType,
    EmbedBuilder,
} from 'discord.js';
import { InteractionHelper } from '../../../utils/interactionHelper.js';
import { successEmbed } from '../../../utils/embeds.js';
import { logger } from '../../../utils/logger.js';
import { TitanBotError, ErrorTypes, replyUserError } from '../../../utils/errorHandler.js';
import { getGuildConfig, setGuildConfig } from '../../../services/config/guildConfig.js';
import {
    getTicketPanelStatus,
    messageHasButtonCustomId,
    formatPanelStatusField,
} from '../../../utils/panelStatus.js';
import { startDashboardSession } from '../../../utils/dashboardSession.js';

function isValidHttpUrl(value) {
    if (!value) return false;
    try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
        return false;
    }
}

function getServerFooterIconUrl(guild, client) {
    return (
        guild?.iconURL({ extension: 'png', size: 128 }) ||
        client?.user?.displayAvatarURL({ extension: 'png', size: 128 }) ||
        undefined
    );
}

function getDonationPanelConfigProxy(guildConfig) {
    return {
        ...guildConfig,
        ticketPanelChannelId: guildConfig.donationPanelChannelId,
        ticketPanelMessageId: guildConfig.donationPanelMessageId,
    };
}

function buildButtonRow(guildConfig, guildId, disabled = false, panelStatus = null) {
    const dmEnabled = guildConfig.donationDmOnClose !== false;
    const showRepost = panelStatus?.exists === false && panelStatus?.reason === 'panel_deleted';

    const buttons = [];

    if (showRepost) {
        buttons.push(
            new ButtonBuilder()
                .setCustomId(`donation_cfg_repost_${guildId}`)
                .setLabel('Repost Panel')
                .setStyle(ButtonStyle.Primary)
                .setEmoji('📌')
                .setDisabled(disabled),
        );
    }

    buttons.push(
        new ButtonBuilder()
            .setCustomId(`donation_cfg_dm_toggle_${guildId}`)
            .setLabel('DM on Close')
            .setStyle(dmEnabled ? ButtonStyle.Success : ButtonStyle.Danger)
            .setEmoji(dmEnabled ? '📬' : '📭')
            .setDisabled(disabled),
        new ButtonBuilder()
            .setCustomId(`donation_cfg_staff_role_btn_${guildId}`)
            .setLabel('Staff Role')
            .setStyle(ButtonStyle.Secondary)
            .setEmoji('🛡️')
            .setDisabled(disabled),
        new ButtonBuilder()
            .setCustomId(`donation_cfg_delete_${guildId}`)
            .setLabel('Delete System')
            .setStyle(ButtonStyle.Danger)
            .setEmoji('🗑️')
            .setDisabled(disabled),
    );

    return new ActionRowBuilder().addComponents(buttons);
}

async function persistPanelMessageId(client, guildId, guildConfig, messageId) {
    if (!messageId) return;
    guildConfig.donationPanelMessageId = messageId;
    if (client.db) {
        await setGuildConfig(client, guildId, guildConfig);
    }
}

export function buildDonationPanelPayload(config, guild = null, client = null) {
    const serverName = guild?.name || 'Donation System';
    const defaultDescription = [
        `**❯ ${serverName.toUpperCase()} DONATIONS**`,
        '',
        '💎 **Want to support the server?**',
        'Open a donation ticket and our team will assist you!',
        '',
        '*Click the button below to create a donation ticket.*',
    ].join('\n');

    const description = config.donationPanelMessage || defaultDescription;
    const footerText = guild ? guild.name : 'Donation System';
    const footerIconUrl = getServerFooterIconUrl(guild, client);

    const embed = new EmbedBuilder()
        .setColor(config.donationPanelColor || getColor('success'))
        .setTitle('💎 DONATION TICKET SYSTEM')
        .setDescription(description)
        .setFooter({
            text: footerText,
            iconURL: footerIconUrl,
        })
        .setTimestamp();

    if (footerIconUrl) {
        embed.setThumbnail(footerIconUrl);
    }

    if (isValidHttpUrl(config.donationPanelBannerUrl)) {
        embed.setImage(config.donationPanelBannerUrl);
    }

    const categoryRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('create_donation')
            .setLabel(config.donationButtonLabel || 'Create Donation Ticket')
            .setEmoji('💎')
            .setStyle(ButtonStyle.Success),
    );

    const rows = [categoryRow];

    if (isValidHttpUrl(config.donationPanelWebUrl)) {
        rows.push(
            new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setLabel('Donation Info')
                    .setURL(config.donationPanelWebUrl)
                    .setStyle(ButtonStyle.Link),
            ),
        );
    }

    return {
        embeds: [embed],
        components: rows,
    };
}

async function deleteExistingDonationPanel(client, guild, guildConfig, fallbackChannel = null) {
    const channelId = guildConfig.donationPanelChannelId;
    if (!channelId) return;

    const channel =
        fallbackChannel ||
        (await guild.channels.fetch(channelId).catch(() => null));
    if (!channel || !channel.messages) return;

    if (guildConfig.donationPanelMessageId) {
        const oldMsg = await channel.messages.fetch(guildConfig.donationPanelMessageId).catch(() => null);
        if (oldMsg) {
            await oldMsg.delete().catch((err) => {
                logger.warn('Failed deleting previous donation panel message:', err.message);
            });
        }
    }

    const messages = await channel.messages.fetch({ limit: 50 }).catch(() => null);
    if (!messages) return;

    const oldPanels = messages.filter(
        (m) =>
            m.author?.id === client?.user?.id &&
            messageHasButtonCustomId(m, 'create_donation'),
    );

    for (const oldPanel of oldPanels.values()) {
        await oldPanel.delete().catch((err) => {
            logger.warn('Failed deleting matching donation panel message:', err.message);
        });
    }
}

async function repostDonationPanel(client, guild, guildConfig, guildId) {
    const channel = await guild.channels.fetch(guildConfig.donationPanelChannelId).catch(() => null);
    if (!channel) {
        throw new TitanBotError(
            'Panel channel missing',
            ErrorTypes.CONFIGURATION,
            'The configured donation panel channel no longer exists. Set a new panel channel from the dashboard.',
        );
    }

    await deleteExistingDonationPanel(client, guild, guildConfig, channel);

    const sentPanel = await channel.send(buildDonationPanelPayload(guildConfig, guild, client));

    await persistPanelMessageId(client, guildId, guildConfig, sentPanel.id);
    return sentPanel;
}

function buildDashboardEmbed(config, guild, panelStatus = null) {
    const panelChannel = config.donationPanelChannelId ? `<#${config.donationPanelChannelId}>` : '`Not set`';
    const staffRole = config.donationStaffRoleId ? `<@&${config.donationStaffRoleId}>` : '`Not set`';
    const logsChannel = config.donationLogsChannelId ? `<#${config.donationLogsChannelId}>` : '`Not set`';
    const transcriptChannel = config.donationTranscriptChannelId ? `<#${config.donationTranscriptChannelId}>` : '`Not set`';

    const openCategoryChannel = config.donationCategoryId ? guild.channels.cache.get(config.donationCategoryId) : null;
    const openCategory = openCategoryChannel ? openCategoryChannel.toString() : '`Not set`';

    const closedCategoryChannel = config.donationClosedCategoryId ? guild.channels.cache.get(config.donationClosedCategoryId) : null;
    const closedCategory = closedCategoryChannel ? closedCategoryChannel.toString() : '`Not set`';

    const rawMsg = config.donationPanelMessage || 'Click the button below to create a donation ticket.';
    const panelMsg = `\`${rawMsg.length > 60 ? rawMsg.substring(0, 60) + '…' : rawMsg}\``;

    const rawTerms = config.donationTermsMessage || config.ticketAutoMsgDonation || '';
    const termsPreview = rawTerms
        ? `\`${rawTerms.replace(/\n+/g, ' ').slice(0, 70)}${rawTerms.length > 70 ? '…' : ''}\``
        : '`Default Terms & Conditions`';

    const btnLabel = `\`${config.donationButtonLabel || 'Create Donation Ticket'}\``;

    const bannerUrlVal = isValidHttpUrl(config.donationPanelBannerUrl)
        ? `[View Banner](${config.donationPanelBannerUrl})`
        : '`Not set`';
    const webUrlVal = isValidHttpUrl(config.donationPanelWebUrl)
        ? `[Open Link](${config.donationPanelWebUrl})`
        : '`Not set`';

    const panelStatusValue = formatPanelStatusField(panelStatus);

    return new EmbedBuilder()
        .setTitle('💎 Donation Ticket Dashboard')
        .setDescription(`Manage donation ticket settings for **${guild.name}**.\nSelect an option below to modify a setting.`)
        .setColor(getColor('success'))
        .addFields(
            { name: 'Panel Status', value: panelStatusValue, inline: false },
            { name: 'Panel Channel', value: panelChannel, inline: true },
            { name: 'Staff Role', value: staffRole, inline: true },
            { name: '\u200B', value: '\u200B', inline: true },
            { name: 'Open Category', value: openCategory, inline: true },
            { name: 'Closed Category', value: closedCategory, inline: true },
            { name: '\u200B', value: '\u200B', inline: true },
            { name: 'Panel Message', value: panelMsg, inline: false },
            { name: 'Terms & Conditions', value: termsPreview, inline: false },
            { name: 'Button Label', value: btnLabel, inline: true },
            { name: 'Banner URL', value: bannerUrlVal, inline: true },
            { name: 'Website URL', value: webUrlVal, inline: true },
            { name: 'Max Donations/User', value: String(config.maxDonationsPerUser || 3), inline: true },
            { name: 'DM on Close', value: config.donationDmOnClose !== false ? 'Enabled' : 'Disabled', inline: true },
            { name: '\u200B', value: '\u200B', inline: true },
            { name: 'Donation Logs Channel', value: logsChannel, inline: true },
            { name: 'Transcript Channel', value: transcriptChannel, inline: true },
            { name: '\u200B', value: '\u200B', inline: true },
        )
        .setFooter({ text: 'Select an option below • Dashboard closes after 10 minutes of inactivity' })
        .setTimestamp();
}

function buildSelectMenu(guildId) {
    return new StringSelectMenuBuilder()
        .setCustomId(`donation_config_${guildId}`)
        .setPlaceholder('Select a setting to configure...')
        .addOptions(
            new StringSelectMenuOptionBuilder()
                .setLabel('Repost Panel')
                .setDescription('Delete old donation panel and post a fresh panel')
                .setValue('repost_panel')
                .setEmoji('📌'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Edit Panel Message')
                .setDescription('Change the message displayed on the donation panel')
                .setValue('panel_message')
                .setEmoji('📝'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Edit Terms & Conditions')
                .setDescription('Create or edit the Terms & Conditions shown when the T&C button is clicked')
                .setValue('terms_message')
                .setEmoji('📜'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Upload Banner Image')
                .setDescription('Drop file gambar di modal untuk dijadikan banner panel')
                .setValue('panel_banner_upload')
                .setEmoji('📤'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Edit Website URL')
                .setDescription('Set or clear the Donation Info / Website link button')
                .setValue('panel_web')
                .setEmoji('🌐'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Edit Button Label')
                .setDescription('Change the label of the donation button')
                .setValue('button_label')
                .setEmoji('💎'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Change Open Category')
                .setDescription('Category where new donation tickets are created')
                .setValue('open_category')
                .setEmoji('📁'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Change Closed Category')
                .setDescription('Category where closed donation tickets are moved')
                .setValue('closed_category')
                .setEmoji('📂'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Set Max Donations per User')
                .setDescription('Limit how many open donation tickets one user can have')
                .setValue('max_tickets')
                .setEmoji('🔢'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Set Donation Logs Channel')
                .setDescription('Channel to receive donation ticket feedback and logs')
                .setValue('logs_channel')
                .setEmoji('🎫'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Set Transcript Channel')
                .setDescription('Channel to receive auto-generated transcripts on deletion')
                .setValue('transcript_channel')
                .setEmoji('📜'),
        );
}

async function refreshDashboard(rootInteraction, guildConfig, guildId, client) {
    const panelStatus = client ? await getTicketPanelStatus(client, rootInteraction.guild, getDonationPanelConfigProxy(guildConfig)) : null;

    if (panelStatus?.recoveredId) {
        await persistPanelMessageId(client, guildId, guildConfig, panelStatus.recoveredId);
    }

    const buttonRow = buildButtonRow(guildConfig, guildId, false, panelStatus);
    const selectRow = new ActionRowBuilder().addComponents(buildSelectMenu(guildId));

    await InteractionHelper.safeEditReply(rootInteraction, {
        embeds: [buildDashboardEmbed(guildConfig, rootInteraction.guild, panelStatus)],
        components: [buttonRow, selectRow],
    }).catch(() => {});
}

async function updateLivePanel(client, guild, config, guildId) {
    if (!config.donationPanelChannelId) return false;
    try {
        const panelStatus = await getTicketPanelStatus(client, guild, getDonationPanelConfigProxy(config));
        if (panelStatus.recoveredId) {
            await persistPanelMessageId(client, guildId, config, panelStatus.recoveredId);
        }
        if (!panelStatus.exists || !panelStatus.message) return false;

        await panelStatus.message.edit(buildDonationPanelPayload(config, guild, client));
        return true;
    } catch (error) {
        logger.warn('Failed to update live donation panel:', error.message);
        return false;
    }
}

export default {
    prefixOnly: false,

    async execute(interaction, config, client) {
        try {
            const guildId = interaction.guild.id;
            const guildConfig = await getGuildConfig(client, guildId);

            if (!guildConfig.donationPanelChannelId) {
                throw new TitanBotError(
                    'Donation ticket system not configured',
                    ErrorTypes.CONFIGURATION,
                    'The donation ticket system has not been set up yet. Run `/donationticket setup` first to configure it.',
                );
            }

            const panelStatus = await getTicketPanelStatus(client, interaction.guild, getDonationPanelConfigProxy(guildConfig));
            if (panelStatus.recoveredId) {
                await persistPanelMessageId(client, guildId, guildConfig, panelStatus.recoveredId);
            }

            const selectRow = new ActionRowBuilder().addComponents(buildSelectMenu(guildId));
            const buttonRow = buildButtonRow(guildConfig, guildId, false, panelStatus);

            await startDashboardSession({
                interaction,
                embeds: [buildDashboardEmbed(guildConfig, interaction.guild, panelStatus)],
                components: [buttonRow, selectRow],
                selectMenuId: `donation_config_${guildId}`,
                buttonMatcher: (customId) =>
                    customId === `donation_cfg_repost_${guildId}` ||
                    customId === `donation_cfg_dm_toggle_${guildId}` ||
                    customId === `donation_cfg_staff_role_btn_${guildId}` ||
                    customId === `donation_cfg_delete_${guildId}`,
                onSelect: async (selectInteraction) => {
                    const selectedOption = selectInteraction.values[0];
                    switch (selectedOption) {
                        case 'repost_panel':
                            await handleRepostPanel(selectInteraction, interaction, guildConfig, guildId, client);
                            break;
                        case 'panel_message':
                            await handlePanelMessage(selectInteraction, interaction, guildConfig, guildId, client);
                            break;
                        case 'terms_message':
                            await handleTermsMessage(selectInteraction, interaction, guildConfig, guildId, client);
                            break;
                        case 'panel_banner_upload':
                            await handlePanelBannerUpload(selectInteraction, interaction, guildConfig, guildId, client);
                            break;
                        case 'panel_web':
                            await handlePanelWeb(selectInteraction, interaction, guildConfig, guildId, client);
                            break;
                        case 'button_label':
                            await handleButtonLabel(selectInteraction, interaction, guildConfig, guildId, client);
                            break;
                        case 'open_category':
                            await handleOpenCategory(selectInteraction, interaction, guildConfig, guildId, client);
                            break;
                        case 'closed_category':
                            await handleClosedCategory(selectInteraction, interaction, guildConfig, guildId, client);
                            break;
                        case 'max_tickets':
                            await handleMaxTickets(selectInteraction, interaction, guildConfig, guildId, client);
                            break;
                        case 'logs_channel':
                            await handleLogsChannel(selectInteraction, interaction, guildConfig, guildId, client);
                            break;
                        case 'transcript_channel':
                            await handleTranscriptChannel(selectInteraction, interaction, guildConfig, guildId, client);
                            break;
                    }
                },
                onButton: async (btnInteraction) => {
                    if (btnInteraction.customId === `donation_cfg_repost_${guildId}`) {
                        await handleRepostPanel(btnInteraction, interaction, guildConfig, guildId, client);
                    } else if (btnInteraction.customId === `donation_cfg_dm_toggle_${guildId}`) {
                        await handleDmOnClose(btnInteraction, interaction, guildConfig, guildId, client);
                    } else if (btnInteraction.customId === `donation_cfg_staff_role_btn_${guildId}`) {
                        await handleStaffRole(btnInteraction, interaction, guildConfig, guildId, client);
                    } else if (btnInteraction.customId === `donation_cfg_delete_${guildId}`) {
                        await handleDeleteSystem(btnInteraction, interaction, guildConfig, guildId, client);
                    }
                },
            });
        } catch (error) {
            if (error instanceof TitanBotError) throw error;
            logger.error('Unexpected error in donation_dashboard:', error);
            throw new TitanBotError(
                `Donation dashboard failed: ${error.message}`,
                ErrorTypes.UNKNOWN,
                'Failed to open the donation configuration dashboard.',
            );
        }
    },
};

async function handlePanelMessage(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    const modal = new ModalBuilder()
        .setCustomId('donation_cfg_panel_msg')
        .setTitle('📝 Edit Panel Message')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('panel_msg_input')
                    .setLabel('Panel Message')
                    .setStyle(TextInputStyle.Paragraph)
                    .setValue(guildConfig.donationPanelMessage || 'Click the button below to create a donation ticket.')
                    .setMaxLength(2000)
                    .setMinLength(1)
                    .setRequired(true),
            ),
        );

    await selectInteraction.showModal(modal);
    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === 'donation_cfg_panel_msg' && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    guildConfig.donationPanelMessage = submitted.fields.getTextInputValue('panel_msg_input').trim();
    await setGuildConfig(client, guildId, guildConfig);
    const panelUpdated = await updateLivePanel(client, rootInteraction.guild, guildConfig, guildId);

    await submitted.reply({
        embeds: [successEmbed('✅ Panel Message Updated', `Panel message updated.${panelUpdated ? '\nLive panel refreshed.' : ''}`)],
        flags: MessageFlags.Ephemeral,
    });
    await refreshDashboard(rootInteraction, guildConfig, guildId, client);
}

async function handleTermsMessage(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    const defaultTermsText = [
        '1. All donations are voluntary to support server maintenance and development.',
        '2. Processed donations are non-refundable.',
        '3. Ensure your In-Game Name (IGN) / Account ID and package details are correct.',
        '4. Only transfer to official payment channels provided in this ticket.',
    ].join('\n');

    const modal = new ModalBuilder()
        .setCustomId('donation_cfg_terms_msg')
        .setTitle('📜 Edit Terms & Conditions')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('terms_msg_input')
                    .setLabel('Terms & Conditions Text')
                    .setStyle(TextInputStyle.Paragraph)
                    .setValue(guildConfig.donationTermsMessage || guildConfig.ticketAutoMsgDonation || defaultTermsText)
                    .setMaxLength(2000)
                    .setMinLength(1)
                    .setRequired(true)
                    .setPlaceholder('Enter your Terms & Conditions rules here...'),
            ),
        );

    await selectInteraction.showModal(modal);
    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === 'donation_cfg_terms_msg' && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const newTerms = submitted.fields.getTextInputValue('terms_msg_input').trim();
    guildConfig.donationTermsMessage = newTerms;
    await setGuildConfig(client, guildId, guildConfig);

    await submitted.reply({
        embeds: [
            successEmbed(
                '✅ Terms & Conditions Updated',
                'The Terms & Conditions text for donation tickets has been saved and will appear when users click **Terms & Conditions**.',
            ),
        ],
        flags: MessageFlags.Ephemeral,
    });
    await refreshDashboard(rootInteraction, guildConfig, guildId, client);
}

async function handlePanelBannerUpload(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    const modalId = 'donation_cfg_panel_banner_file';
    await selectInteraction.showModal({
        custom_id: modalId,
        title: 'Set Donation Banner Image',
        components: [
            {
                type: 18,
                label: 'Upload banner image file',
                description: 'Drop file here or browse (.png, .jpg, .gif, .webp)',
                component: {
                    type: 19,
                    custom_id: 'banner_file_upload',
                    min_values: 1,
                    max_values: 1,
                    required: true,
                },
            },
        ],
    });

    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === modalId && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const uploadedCollection = submitted.fields?.getUploadedFiles?.('banner_file_upload');
    const resolvedAttachments = submitted.data?.resolved?.attachments ?? submitted.resolved?.attachments;

    let attachment = null;
    if (uploadedCollection && typeof uploadedCollection.first === 'function') {
        attachment = uploadedCollection.first();
    } else if (uploadedCollection instanceof Map || uploadedCollection instanceof Set) {
        attachment = [...uploadedCollection.values()][0] ?? null;
    } else if (Array.isArray(uploadedCollection)) {
        attachment = uploadedCollection[0] ?? null;
    }

    if (!attachment && resolvedAttachments) {
        if (typeof resolvedAttachments.first === 'function') {
            attachment = resolvedAttachments.first();
        } else if (resolvedAttachments instanceof Map) {
            attachment = [...resolvedAttachments.values()][0] ?? null;
        } else if (typeof resolvedAttachments === 'object') {
            attachment = Object.values(resolvedAttachments)[0] ?? null;
        }
    }

    if (!attachment?.url) {
        await replyUserError(submitted, {
            type: ErrorTypes.VALIDATION,
            message: 'File gambar tidak terbaca. Pastikan kamu mengunggah file gambar yang valid.',
        });
        return;
    }

    guildConfig.donationPanelBannerUrl = attachment.url;
    await setGuildConfig(client, guildId, guildConfig);
    const panelUpdated = await updateLivePanel(client, rootInteraction.guild, guildConfig, guildId);

    await submitted.reply({
        embeds: [
            successEmbed('✅ Banner Image Updated', `Banner berhasil dipasang.${panelUpdated ? '\nPanel live sudah diperbarui.' : ''}`).setImage(attachment.url),
        ],
        flags: MessageFlags.Ephemeral,
    });
    await refreshDashboard(rootInteraction, guildConfig, guildId, client);
}

async function handlePanelWeb(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    const modal = new ModalBuilder()
        .setCustomId('donation_cfg_panel_web')
        .setTitle('🌐 Edit Website URL')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('panel_web_input')
                    .setLabel('Website / Donation Info URL (kosongkan untuk hapus)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(guildConfig.donationPanelWebUrl || '')
                    .setMaxLength(500)
                    .setRequired(false)
                    .setPlaceholder('https://website-kamu.com'),
            ),
        );

    await selectInteraction.showModal(modal);
    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === 'donation_cfg_panel_web' && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const newUrl = submitted.fields.getTextInputValue('panel_web_input').trim();
    if (newUrl && !isValidHttpUrl(newUrl)) {
        await replyUserError(submitted, {
            type: ErrorTypes.VALIDATION,
            message: 'URL tidak valid. Pastikan diawali dengan `https://` atau `http://`.',
        });
        return;
    }

    guildConfig.donationPanelWebUrl = newUrl || null;
    await setGuildConfig(client, guildId, guildConfig);
    const panelUpdated = await updateLivePanel(client, rootInteraction.guild, guildConfig, guildId);

    await submitted.reply({
        embeds: [successEmbed('✅ Website URL Updated', `${newUrl ? `Website URL diubah menjadi:\n${newUrl}` : 'Website URL telah dihapus.'}${panelUpdated ? '\nPanel live diperbarui.' : ''}`)],
        flags: MessageFlags.Ephemeral,
    });
    await refreshDashboard(rootInteraction, guildConfig, guildId, client);
}

async function handleButtonLabel(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    const modal = new ModalBuilder()
        .setCustomId('donation_cfg_btn_label')
        .setTitle('💎 Edit Donation Button')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('btn_label_input')
                    .setLabel('Button Label (max 80 characters)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(guildConfig.donationButtonLabel || 'Create Donation Ticket')
                    .setMaxLength(80)
                    .setMinLength(1)
                    .setRequired(true),
            ),
        );

    await selectInteraction.showModal(modal);
    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === 'donation_cfg_btn_label' && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const newLabel = submitted.fields.getTextInputValue('btn_label_input').trim();
    guildConfig.donationButtonLabel = newLabel;
    await setGuildConfig(client, guildId, guildConfig);
    const panelUpdated = await updateLivePanel(client, rootInteraction.guild, guildConfig, guildId);

    await submitted.reply({
        embeds: [successEmbed('✅ Button Label Updated', `Label tombol diubah menjadi \`${newLabel}\`.${panelUpdated ? '\nPanel live diperbarui.' : ''}`)],
        flags: MessageFlags.Ephemeral,
    });
    await refreshDashboard(rootInteraction, guildConfig, guildId, client);
}

async function handleStaffRole(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    await selectInteraction.deferUpdate();
    const roleSelect = new RoleSelectMenuBuilder()
        .setCustomId('donation_cfg_staff_role')
        .setPlaceholder('Select the donation staff role...')
        .setMaxValues(1);

    await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('🛡️ Change Donation Staff Role')
                .setDescription(`**Current:** ${guildConfig.donationStaffRoleId ? `<@&${guildConfig.donationStaffRoleId}>` : '`Not set`'}`)
                .setColor(getColor('info')),
        ],
        components: [new ActionRowBuilder().addComponents(roleSelect)],
        flags: MessageFlags.Ephemeral,
    });

    const roleCollector = rootInteraction.channel.createMessageComponentCollector({
        componentType: ComponentType.RoleSelect,
        filter: i => i.user.id === selectInteraction.user.id && i.customId === 'donation_cfg_staff_role',
        time: 60_000,
        max: 1,
    });

    roleCollector.on('collect', async roleInteraction => {
        await roleInteraction.deferUpdate();
        const role = roleInteraction.roles.first();
        guildConfig.donationStaffRoleId = role.id;
        await setGuildConfig(client, guildId, guildConfig);

        await roleInteraction.followUp({
            embeds: [successEmbed('Staff Role Updated', `Donation staff role set to ${role}.`)],
            flags: MessageFlags.Ephemeral,
        });
        await refreshDashboard(rootInteraction, guildConfig, guildId, client);
    });
}

async function handleOpenCategory(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    await selectInteraction.deferUpdate();
    const channelSelect = new ChannelSelectMenuBuilder()
        .setCustomId('donation_cfg_open_cat')
        .setPlaceholder('Select a category...')
        .addChannelTypes(ChannelType.GuildCategory)
        .setMaxValues(1);

    await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('📁 Change Open Donations Category')
                .setDescription(`**Current:** ${guildConfig.donationCategoryId ? `<#${guildConfig.donationCategoryId}>` : '`Not set`'}`)
                .setColor(getColor('info')),
        ],
        components: [new ActionRowBuilder().addComponents(channelSelect)],
        flags: MessageFlags.Ephemeral,
    });

    const catCollector = rootInteraction.channel.createMessageComponentCollector({
        componentType: ComponentType.ChannelSelect,
        filter: i => i.user.id === selectInteraction.user.id && i.customId === 'donation_cfg_open_cat',
        time: 60_000,
        max: 1,
    });

    catCollector.on('collect', async catInteraction => {
        await catInteraction.deferUpdate();
        const category = catInteraction.channels.first();
        guildConfig.donationCategoryId = category.id;
        await setGuildConfig(client, guildId, guildConfig);

        await catInteraction.followUp({
            embeds: [successEmbed('Open Category Updated', `New donation tickets will be created in **${category.name}**.`)],
            flags: MessageFlags.Ephemeral,
        });
        await refreshDashboard(rootInteraction, guildConfig, guildId, client);
    });
}

async function handleClosedCategory(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    await selectInteraction.deferUpdate();
    const channelSelect = new ChannelSelectMenuBuilder()
        .setCustomId('donation_cfg_closed_cat')
        .setPlaceholder('Select a category...')
        .addChannelTypes(ChannelType.GuildCategory)
        .setMaxValues(1);

    await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('📂 Change Closed Donations Category')
                .setDescription(`**Current:** ${guildConfig.donationClosedCategoryId ? `<#${guildConfig.donationClosedCategoryId}>` : '`Not set`'}`)
                .setColor(getColor('info')),
        ],
        components: [new ActionRowBuilder().addComponents(channelSelect)],
        flags: MessageFlags.Ephemeral,
    });

    const catCollector = rootInteraction.channel.createMessageComponentCollector({
        componentType: ComponentType.ChannelSelect,
        filter: i => i.user.id === selectInteraction.user.id && i.customId === 'donation_cfg_closed_cat',
        time: 60_000,
        max: 1,
    });

    catCollector.on('collect', async catInteraction => {
        await catInteraction.deferUpdate();
        const category = catInteraction.channels.first();
        guildConfig.donationClosedCategoryId = category.id;
        await setGuildConfig(client, guildId, guildConfig);

        await catInteraction.followUp({
            embeds: [successEmbed('Closed Category Updated', `Closed donation tickets will be moved to **${category.name}**.`)],
            flags: MessageFlags.Ephemeral,
        });
        await refreshDashboard(rootInteraction, guildConfig, guildId, client);
    });
}

async function handleMaxTickets(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    const modal = new ModalBuilder()
        .setCustomId('donation_cfg_max_tickets')
        .setTitle('Set Max Donations per User')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('max_tickets_input')
                    .setLabel('Max Open Donation Tickets (1–10)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(String(guildConfig.maxDonationsPerUser || 3))
                    .setMaxLength(2)
                    .setMinLength(1)
                    .setRequired(true),
            ),
        );

    await selectInteraction.showModal(modal);
    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === 'donation_cfg_max_tickets' && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const newMax = parseInt(submitted.fields.getTextInputValue('max_tickets_input').trim(), 10);
    if (Number.isNaN(newMax) || newMax < 1 || newMax > 10) {
        await replyUserError(submitted, {
            type: ErrorTypes.VALIDATION,
            message: 'Max donation tickets must be a whole number between **1** and **10**.',
        });
        return;
    }

    guildConfig.maxDonationsPerUser = newMax;
    await setGuildConfig(client, guildId, guildConfig);

    await submitted.reply({
        embeds: [successEmbed('Max Donations Updated', `Users can now have at most **${newMax}** open donation ticket(s) at a time.`)],
        flags: MessageFlags.Ephemeral,
    });
    await refreshDashboard(rootInteraction, guildConfig, guildId, client);
}

async function handleDmOnClose(btnInteraction, rootInteraction, guildConfig, guildId, client) {
    await btnInteraction.deferUpdate();
    const newState = guildConfig.donationDmOnClose === false;
    guildConfig.donationDmOnClose = newState;
    await setGuildConfig(client, guildId, guildConfig);

    await btnInteraction.followUp({
        embeds: [successEmbed('DM on Close Updated', `Users will **${newState ? 'now' : 'no longer'}** receive a DM when their donation ticket is closed.`)],
        flags: MessageFlags.Ephemeral,
    });
    await refreshDashboard(rootInteraction, guildConfig, guildId, client);
}

async function handleLogsChannel(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    await selectInteraction.deferUpdate();
    const channelSelect = new ChannelSelectMenuBuilder()
        .setCustomId('donation_cfg_logs_channel')
        .setPlaceholder('Select a channel...')
        .addChannelTypes(ChannelType.GuildText)
        .setMaxValues(1);

    await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('🎫 Select Donation Logs Channel')
                .setDescription('Choose where donation ticket feedback and lifecycle events will be sent.')
                .setColor(getColor('info')),
        ],
        components: [new ActionRowBuilder().addComponents(channelSelect)],
        flags: MessageFlags.Ephemeral,
    });

    const collector = rootInteraction.channel.createMessageComponentCollector({
        componentType: ComponentType.ChannelSelect,
        filter: i => i.user.id === selectInteraction.user.id && i.customId === 'donation_cfg_logs_channel',
        time: 60_000,
        max: 1,
    });

    collector.on('collect', async channelInteraction => {
        await channelInteraction.deferUpdate();
        const channel = channelInteraction.channels.first();
        guildConfig.donationLogsChannelId = channel.id;
        await setGuildConfig(client, guildId, guildConfig);

        await channelInteraction.followUp({
            embeds: [successEmbed('Logs Channel Updated', `Donation logs will be sent to ${channel}`)],
            flags: MessageFlags.Ephemeral,
        });
        await refreshDashboard(rootInteraction, guildConfig, guildId, client);
    });
}

async function handleTranscriptChannel(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    await selectInteraction.deferUpdate();
    const channelSelect = new ChannelSelectMenuBuilder()
        .setCustomId('donation_cfg_transcript_channel')
        .setPlaceholder('Select a channel...')
        .addChannelTypes(ChannelType.GuildText)
        .setMaxValues(1);

    await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('📜 Select Transcript Channel')
                .setDescription('Choose where auto-generated transcripts will be sent when donation tickets are deleted.')
                .setColor(getColor('info')),
        ],
        components: [new ActionRowBuilder().addComponents(channelSelect)],
        flags: MessageFlags.Ephemeral,
    });

    const collector = rootInteraction.channel.createMessageComponentCollector({
        componentType: ComponentType.ChannelSelect,
        filter: i => i.user.id === selectInteraction.user.id && i.customId === 'donation_cfg_transcript_channel',
        time: 60_000,
        max: 1,
    });

    collector.on('collect', async channelInteraction => {
        await channelInteraction.deferUpdate();
        const channel = channelInteraction.channels.first();
        guildConfig.donationTranscriptChannelId = channel.id;
        await setGuildConfig(client, guildId, guildConfig);

        await channelInteraction.followUp({
            embeds: [successEmbed('Transcript Channel Updated', `Donation transcripts will be sent to ${channel}`)],
            flags: MessageFlags.Ephemeral,
        });
        await refreshDashboard(rootInteraction, guildConfig, guildId, client);
    });
}

async function handleRepostPanel(btnInteraction, rootInteraction, guildConfig, guildId, client) {
    await btnInteraction.deferUpdate();
    const sentPanel = await repostDonationPanel(client, rootInteraction.guild, guildConfig, guildId);

    await btnInteraction.followUp({
        embeds: [
            successEmbed(
                'Panel Reposted',
                `Old donation panel removed and a new panel was posted in <#${guildConfig.donationPanelChannelId}>.${sentPanel.url ? `\n[Open panel message](${sentPanel.url})` : ''}`,
            ),
        ],
        flags: MessageFlags.Ephemeral,
    }).catch(() => {});

    await refreshDashboard(rootInteraction, guildConfig, guildId, client);
}

async function handleDeleteSystem(btnInteraction, rootInteraction, guildConfig, guildId, client) {
    const deleteModal = new ModalBuilder()
        .setCustomId('donation_delete_confirm_modal')
        .setTitle('Delete Donation System')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('delete_confirmation')
                    .setLabel('Type "DELETE" to confirm')
                    .setStyle(TextInputStyle.Short)
                    .setPlaceholder('DELETE')
                    .setMaxLength(6)
                    .setMinLength(6)
                    .setRequired(true),
            ),
        );

    await btnInteraction.showModal(deleteModal);
    const submitted = await btnInteraction
        .awaitModalSubmit({
            filter: i => i.customId === 'donation_delete_confirm_modal' && i.user.id === btnInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) {
        await refreshDashboard(rootInteraction, guildConfig, guildId, client);
        return;
    }

    const confirmation = submitted.fields.getTextInputValue('delete_confirmation').trim();
    if (confirmation !== 'DELETE') {
        await replyUserError(submitted, {
            type: ErrorTypes.UNKNOWN,
            message: 'You must type "DELETE" exactly to confirm deletion.',
        });
        await refreshDashboard(rootInteraction, guildConfig, guildId, client);
        return;
    }

    await submitted.deferUpdate();

    const keysToDelete = [
        'donationPanelChannelId',
        'donationPanelMessageId',
        'donationStaffRoleId',
        'donationCategoryId',
        'donationClosedCategoryId',
        'donationPanelMessage',
        'donationTermsMessage',
        'donationPanelBannerUrl',
        'donationPanelWebUrl',
        'donationButtonLabel',
        'maxDonationsPerUser',
        'donationDmOnClose',
        'donationLogsChannelId',
        'donationTranscriptChannelId',
    ];

    if (guildConfig.donationPanelChannelId) {
        try {
            const panelChannel = await client.guilds.cache.get(guildId)?.channels.fetch(guildConfig.donationPanelChannelId).catch(() => null);
            if (panelChannel) {
                await deleteExistingDonationPanel(client, client.guilds.cache.get(guildId), guildConfig, panelChannel);
            }
        } catch (panelDeleteError) {
            logger.warn('Could not delete donation panel message:', panelDeleteError.message);
        }
    }

    for (const key of keysToDelete) {
        delete guildConfig[key];
    }

    await setGuildConfig(client, guildId, guildConfig);

    await submitted.followUp({
        embeds: [
            successEmbed(
                '✅ Donation System Deleted',
                'All donation ticket configuration has been cleared. Run `/donationticket setup` to set it up again.',
            ),
        ],
        flags: MessageFlags.Ephemeral,
    });

    await InteractionHelper.safeEditReply(rootInteraction, {
        embeds: [
            new EmbedBuilder()
                .setTitle('Donation System Deleted')
                .setDescription('The donation ticket configuration has been cleared.')
                .setColor(getColor('error'))
                .setTimestamp(),
        ],
        components: [],
    }).catch(() => {});
}
