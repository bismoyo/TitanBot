import path from 'node:path';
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
    UserSelectMenuBuilder,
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
import { getGuildTicketStats } from '../../../utils/database/tickets.js';
import { getUserTicketCount } from '../../../services/ticket.js';
import {
    getTicketPanelStatus,
    messageHasButtonCustomId,
    formatPanelStatusField,
} from '../../../utils/panelStatus.js';
import { startDashboardSession } from '../../../utils/dashboardSession.js';
import {
    saveWelcomeImageFromSource,
    buildWelcomeImageAttachment,
} from '../../../utils/welcomeImageStorage.js';

const TICKET_ASSETS_DIR = path.resolve(
    process.env.TICKET_ASSETS_DIR || './assets/ticket'
);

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

function buildButtonRow(guildConfig, guildId, disabled = false, panelStatus = null) {
    const dmEnabled = guildConfig.dmOnClose !== false;
    const showRepost = panelStatus?.exists === false && panelStatus?.reason === 'panel_deleted';

    const buttons = [];

    if (showRepost) {
        buttons.push(
            new ButtonBuilder()
                .setCustomId(`ticket_cfg_repost_${guildId}`)
                .setLabel('Repost Panel')
                .setStyle(ButtonStyle.Primary)
                .setEmoji('📌')
                .setDisabled(disabled),
        );
    }

    buttons.push(
        new ButtonBuilder()
            .setCustomId(`ticket_cfg_dm_toggle_${guildId}`)
            .setLabel('DM on Close')
            .setStyle(dmEnabled ? ButtonStyle.Success : ButtonStyle.Danger)
            .setEmoji(dmEnabled ? '📬' : '📭')
            .setDisabled(disabled),
        new ButtonBuilder()
            .setCustomId(`ticket_cfg_staff_role_btn_${guildId}`)
            .setLabel('Staff Role')
            .setStyle(ButtonStyle.Secondary)
            .setEmoji('🛡️')
            .setDisabled(disabled),
        new ButtonBuilder()
            .setCustomId(`ticket_cfg_delete_${guildId}`)
            .setLabel('Delete System')
            .setStyle(ButtonStyle.Danger)
            .setEmoji('🗑️')
            .setDisabled(disabled),
    );

    return new ActionRowBuilder().addComponents(buttons);
}

async function persistPanelMessageId(client, guildId, guildConfig, messageId) {
    if (!messageId) return;
    guildConfig.ticketPanelMessageId = messageId;
    if (client.db) {
        await setGuildConfig(client, guildId, guildConfig);
    }
}

export function buildTicketPanelPayload(config, guild = null, client = null) {
    const serverName = guild?.name || 'Ticket System';
    const defaultDescription = [
        `**❯ ${serverName.toUpperCase()}**`,
        '',
        '✓ **Need something?**',
        'Open a ticket and let us help you!',
        '',
        '🕒 **Working Hours:**',
        '24/7 Support & Assistance',
        '',
        '*Click one of the buttons below to create a ticket. Our team will assist you shortly!*',
    ].join('\n');

    const description = config.ticketPanelMessage || defaultDescription;
    const footerText = guild ? guild.name : 'Ticket System';
    const footerIconUrl = getServerFooterIconUrl(guild, client);

    const embed = new EmbedBuilder()
        .setColor(config.ticketPanelColor || getColor('info'))
        .setTitle('TICKET SYSTEM')
        .setDescription(description)
        .setFooter({
            text: footerText,
            iconURL: footerIconUrl,
        })
        .setTimestamp();

    const files = [];

    // Thumbnail terpisah dari icon server
    if (guild?.id && config.ticketPanelThumbnailPath) {
        const thumbAsset = buildWelcomeImageAttachment({
            guildId: `${guild.id}_ticket_thumb`,
            storedPath: config.ticketPanelThumbnailPath,
            baseDir: TICKET_ASSETS_DIR,
        });
        if (thumbAsset) {
            files.push(thumbAsset.attachment);
            embed.setThumbnail(`attachment://${thumbAsset.fileName}`);
        }
    } else if (
        isValidHttpUrl(config.ticketPanelThumbnailUrl) &&
        !config.ticketPanelThumbnailUrl.includes('/ephemeral-attachments/')
    ) {
        embed.setThumbnail(config.ticketPanelThumbnailUrl);
    }

    // Banner panel (file lokal atau URL permanen)
    if (guild?.id && config.ticketPanelBannerPath) {
        const bannerAsset = buildWelcomeImageAttachment({
            guildId: `${guild.id}_ticket_banner`,
            storedPath: config.ticketPanelBannerPath,
            baseDir: TICKET_ASSETS_DIR,
        });
        if (bannerAsset) {
            files.push(bannerAsset.attachment);
            embed.setImage(`attachment://${bannerAsset.fileName}`);
        }
    } else if (
        isValidHttpUrl(config.ticketPanelBannerUrl) &&
        !config.ticketPanelBannerUrl.includes('/ephemeral-attachments/')
    ) {
        embed.setImage(config.ticketPanelBannerUrl);
    }

    const categoryRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('create_ticket:type:bug')
            .setLabel(config.ticketButtonBugLabel || 'Bug')
            .setEmoji('🐛')
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId('create_ticket:type:cheat')
            .setLabel(config.ticketButtonCheatLabel || 'Cheat')
            .setEmoji('🚨')
            .setStyle(ButtonStyle.Danger),
    );

    const rows = [categoryRow];

    if (isValidHttpUrl(config.ticketPanelWebUrl)) {
        rows.push(
            new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setLabel('Known Issues')
                    .setURL(config.ticketPanelWebUrl)
                    .setStyle(ButtonStyle.Link),
            ),
        );
    }

    return {
        embeds: [embed],
        components: rows,
        files,
    };
}

async function deleteExistingTicketPanel(client, guild, guildConfig, fallbackChannel = null) {
    const channelId = guildConfig.ticketPanelChannelId;
    if (!channelId) return;

    const channel =
        fallbackChannel ||
        (await guild.channels.fetch(channelId).catch(() => null));
    if (!channel || !channel.messages) return;

    if (guildConfig.ticketPanelMessageId) {
        const oldMsg = await channel.messages.fetch(guildConfig.ticketPanelMessageId).catch(() => null);
        if (oldMsg) {
            await oldMsg.delete().catch((err) => {
                logger.warn('Failed deleting previous ticket panel message:', err.message);
            });
        }
    }

    const messages = await channel.messages.fetch({ limit: 50 }).catch(() => null);
    if (!messages) return;

    const oldPanels = messages.filter(
        (m) =>
            m.author?.id === client?.user?.id &&
            messageHasButtonCustomId(m, 'create_ticket'),
    );

    for (const oldPanel of oldPanels.values()) {
        await oldPanel.delete().catch((err) => {
            logger.warn('Failed deleting matching ticket panel message:', err.message);
        });
    }
}

async function repostTicketPanel(client, guild, guildConfig, guildId) {
    const channel = await guild.channels.fetch(guildConfig.ticketPanelChannelId).catch(() => null);
    if (!channel) {
        throw new TitanBotError(
            'Panel channel missing',
            ErrorTypes.CONFIGURATION,
            'The configured ticket panel channel no longer exists. Set a new panel channel from the dashboard.',
        );
    }

    await deleteExistingTicketPanel(client, guild, guildConfig, channel);

    const sentPanel = await channel.send(buildTicketPanelPayload(guildConfig, guild, client));

    await persistPanelMessageId(client, guildId, guildConfig, sentPanel.id);
    return sentPanel;
}

function formatCloseDuration(ms) {
    if (ms == null) return '`N/A`';
    const hours = Math.floor(ms / 3_600_000);
    const minutes = Math.floor((ms % 3_600_000) / 60_000);
    if (hours > 0) return `${hours}h ${minutes}m`;
    return `${minutes}m`;
}

function buildDashboardEmbed(config, guild, panelStatus = null, ticketStats = null) {
    const panelChannel = config.ticketPanelChannelId ? `<#${config.ticketPanelChannelId}>` : '`Not set`';
    const staffRole = config.ticketStaffRoleId ? `<@&${config.ticketStaffRoleId}>` : '`Not set`';
    const ticketLogsChannel = config.ticketLogsChannelId ? `<#${config.ticketLogsChannelId}>` : '`Not set`';
    const transcriptChannel = config.ticketTranscriptChannelId ? `<#${config.ticketTranscriptChannelId}>` : '`Not set`';

    const openCategoryChannel = config.ticketCategoryId ? guild.channels.cache.get(config.ticketCategoryId) : null;
    const openCategory = openCategoryChannel ? openCategoryChannel.toString() : '`Not set`';

    const closedCategoryChannel = config.ticketClosedCategoryId ? guild.channels.cache.get(config.ticketClosedCategoryId) : null;
    const closedCategory = closedCategoryChannel ? closedCategoryChannel.toString() : '`Not set`';

    const rawMsg = config.ticketPanelMessage || 'Click the button below to create a support ticket.';
    const panelMsg = `\`${rawMsg.length > 60 ? rawMsg.substring(0, 60) + '…' : rawMsg}\``;

    const btnBug = config.ticketButtonBugLabel || 'Bug';
    const btnCheat = config.ticketButtonCheatLabel || 'Cheat';
    const btnLabel = `\`${btnBug}\` • \`${btnCheat}\``;

    const bannerUrlVal = config.ticketPanelBannerPath
        ? '`Local file`'
        : isValidHttpUrl(config.ticketPanelBannerUrl)
            ? `[View Banner](${config.ticketPanelBannerUrl})`
            : '`Not set`';
    const thumbVal = config.ticketPanelThumbnailPath
        ? '`Local file`'
        : isValidHttpUrl(config.ticketPanelThumbnailUrl)
            ? `[View Thumb](${config.ticketPanelThumbnailUrl})`
            : '`Not set`';
    const webUrlVal = isValidHttpUrl(config.ticketPanelWebUrl)
        ? `[Open Link](${config.ticketPanelWebUrl})`
        : '`Not set`';

    let panelStatusValue = formatPanelStatusField(panelStatus);

    const openTickets = ticketStats ? String(ticketStats.openCount) : '`—`';
    const avgCloseTime = ticketStats ? formatCloseDuration(ticketStats.avgCloseTimeMs) : '`—`';
    const feedbackSummary = ticketStats?.feedbackCount
        ? `${ticketStats.avgRating}/5 (${ticketStats.feedbackCount} rating${ticketStats.feedbackCount !== 1 ? 's' : ''})`
        : '`No ratings yet`';

    return new EmbedBuilder()
        .setTitle('🎫 Ticket System Dashboard')
        .setDescription(`Manage ticket system settings for **${guild.name}**.\nSelect an option below to modify a setting.`)
        .setColor(getColor('info'))
        .addFields(
            { name: 'Panel Status', value: panelStatusValue, inline: false },
            { name: 'Panel Channel', value: panelChannel, inline: true },
            { name: 'Staff Role', value: staffRole, inline: true },
            { name: '\u200B', value: '\u200B', inline: true },
            { name: 'Open Tickets Category', value: openCategory, inline: true },
            { name: 'Closed Tickets Category', value: closedCategory, inline: true },
            { name: '\u200B', value: '\u200B', inline: true },
            { name: 'Panel Message', value: panelMsg, inline: false },
            { name: 'Button Labels', value: btnLabel, inline: true },
            { name: 'Banner', value: bannerUrlVal, inline: true },
            { name: 'Thumbnail', value: thumbVal, inline: true },
            { name: 'Website URL', value: webUrlVal, inline: true },
            { name: 'Max Tickets/User', value: String(config.maxTicketsPerUser || 3), inline: true },
            { name: 'DM on Close', value: config.dmOnClose !== false ? 'Enabled' : 'Disabled', inline: true },
            { name: 'Ticket Logs Channel', value: ticketLogsChannel, inline: true },
            { name: 'Transcript Channel', value: transcriptChannel, inline: true },
            { name: '\u200B', value: '\u200B', inline: true },
            { name: 'Open Tickets', value: openTickets, inline: true },
            { name: 'Avg Close Time', value: avgCloseTime, inline: true },
            { name: 'Feedback Rating', value: feedbackSummary, inline: true },
        )
        .setFooter({ text: 'Select an option below • Dashboard closes after 10 minutes of inactivity' })
        .setTimestamp();
}

function buildSelectMenu(guildId) {
    return new StringSelectMenuBuilder()
        .setCustomId(`ticket_config_${guildId}`)
        .setPlaceholder('Select a setting to configure...')
        .addOptions(
            new StringSelectMenuOptionBuilder()
                .setLabel('Repost Panel')
                .setDescription('Delete old ticket panel and post a fresh panel')
                .setValue('repost_panel')
                .setEmoji('📌'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Edit Panel Message')
                .setDescription('Change the message displayed on the ticket creation panel')
                .setValue('panel_message')
                .setEmoji('📝'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Upload Banner Image')
                .setDescription('Drop file gambar di modal untuk dijadikan banner panel')
                .setValue('panel_banner_upload')
                .setEmoji('📤'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Upload Thumbnail Image')
                .setDescription('Drop file gambar untuk thumbnail pojok kanan atas panel')
                .setValue('panel_thumbnail_upload')
                .setEmoji('🖼️'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Edit Website URL')
                .setDescription('Set or clear the Known Issues / Website link button')
                .setValue('panel_web')
                .setEmoji('🌐'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Edit Button 1 (Bug)')
                .setDescription('Change the label of the Bug button')
                .setValue('button_bug')
                .setEmoji('🐛'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Edit Button 2 (Cheat)')
                .setDescription('Change the label of the Cheat button')
                .setValue('button_cheat')
                .setEmoji('🚨'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Change Open Tickets Category')
                .setDescription('Category where new tickets are created')
                .setValue('open_category')
                .setEmoji('📁'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Change Closed Tickets Category')
                .setDescription('Category where closed tickets are moved')
                .setValue('closed_category')
                .setEmoji('📂'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Set Max Tickets per User')
                .setDescription('Limit how many open tickets one user can have at once')
                .setValue('max_tickets')
                .setEmoji('🔢'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Set Ticket Logs Channel')
                .setDescription('Channel to receive ticket feedback, lifecycle events, and logs')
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
    const panelStatus = client ? await getTicketPanelStatus(client, rootInteraction.guild, guildConfig) : null;
    const ticketStats = client ? await getGuildTicketStats(guildId) : null;

    if (panelStatus?.recoveredId) {
        await persistPanelMessageId(client, guildId, guildConfig, panelStatus.recoveredId);
    }

    const buttonRow = buildButtonRow(guildConfig, guildId, false, panelStatus);
    const selectRow = new ActionRowBuilder().addComponents(buildSelectMenu(guildId));

    await InteractionHelper.safeEditReply(rootInteraction, {
        embeds: [buildDashboardEmbed(guildConfig, rootInteraction.guild, panelStatus, ticketStats)],
        components: [buttonRow, selectRow],
    }).catch(() => {});
}

async function updateLivePanel(client, guild, config, guildId) {
    if (!config.ticketPanelChannelId) return false;
    try {
        const panelStatus = await getTicketPanelStatus(client, guild, config);
        if (panelStatus.recoveredId) {
            await persistPanelMessageId(client, guildId, config, panelStatus.recoveredId);
        }
        if (!panelStatus.exists || !panelStatus.message) return false;

        await panelStatus.message.edit(buildTicketPanelPayload(config, guild, client));
        return true;
    } catch (error) {
        logger.warn('Failed to update live ticket panel:', error.message);
        return false;
    }
}

export default {
    prefixOnly: false,

    async execute(interaction, config, client) {
        try {
            const guildId = interaction.guild.id;
            const guildConfig = await getGuildConfig(client, guildId);

            if (!guildConfig.ticketPanelChannelId) {
                throw new TitanBotError(
                    'Ticket system not configured',
                    ErrorTypes.CONFIGURATION,
                    'The ticket system has not been set up yet. Run `/ticket setup` first to configure it.',
                );
            }

            const panelStatus = await getTicketPanelStatus(client, interaction.guild, guildConfig);
            if (panelStatus.recoveredId) {
                await persistPanelMessageId(client, guildId, guildConfig, panelStatus.recoveredId);
            }

            const ticketStats = await getGuildTicketStats(guildId);
            const selectRow = new ActionRowBuilder().addComponents(buildSelectMenu(guildId));
            const buttonRow = buildButtonRow(guildConfig, guildId, false, panelStatus);

            await startDashboardSession({
                interaction,
                embeds: [buildDashboardEmbed(guildConfig, interaction.guild, panelStatus, ticketStats)],
                components: [buttonRow, selectRow],
                selectMenuId: `ticket_config_${guildId}`,
                buttonMatcher: (customId) =>
                    customId === `ticket_cfg_repost_${guildId}` ||
                    customId === `ticket_cfg_dm_toggle_${guildId}` ||
                    customId === `ticket_cfg_staff_role_btn_${guildId}` ||
                    customId === `ticket_cfg_delete_${guildId}`,
                onSelect: async (selectInteraction) => {
                    const selectedOption = selectInteraction.values[0];
                    switch (selectedOption) {
                        case 'repost_panel':
                            await handleRepostPanel(selectInteraction, interaction, guildConfig, guildId, client);
                            break;
                        case 'panel_message':
                            await handlePanelMessage(selectInteraction, interaction, guildConfig, guildId, client);
                            break;
                        case 'panel_banner_upload':
                            await handlePanelBannerUpload(selectInteraction, interaction, guildConfig, guildId, client);
                            break;
                        case 'panel_thumbnail_upload':
                            await handlePanelThumbnailUpload(selectInteraction, interaction, guildConfig, guildId, client);
                            break;
                        case 'panel_web':
                            await handlePanelWeb(selectInteraction, interaction, guildConfig, guildId, client);
                            break;
                        case 'button_bug':
                            await handleSingleButtonLabel(selectInteraction, interaction, guildConfig, guildId, client, 'bug');
                            break;
                        case 'button_cheat':
                            await handleSingleButtonLabel(selectInteraction, interaction, guildConfig, guildId, client, 'cheat');
                            break;
                        case 'staff_role':
                            await handleStaffRole(selectInteraction, interaction, guildConfig, guildId, client);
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
                    if (btnInteraction.customId === `ticket_cfg_repost_${guildId}`) {
                        await handleRepostPanel(btnInteraction, interaction, guildConfig, guildId, client);
                    } else if (btnInteraction.customId === `ticket_cfg_dm_toggle_${guildId}`) {
                        await handleDmOnClose(btnInteraction, interaction, guildConfig, guildId, client);
                    } else if (btnInteraction.customId === `ticket_cfg_staff_role_btn_${guildId}`) {
                        await handleStaffRole(btnInteraction, interaction, guildConfig, guildId, client);
                    } else if (btnInteraction.customId === `ticket_cfg_delete_${guildId}`) {
                        await handleDeleteSystem(btnInteraction, interaction, guildConfig, guildId, client);
                    }
                },
            });
        } catch (error) {
            if (error instanceof TitanBotError) throw error;
            logger.error('Unexpected error in ticket_config:', error);
            throw new TitanBotError(
                `Ticket config failed: ${error.message}`,
                ErrorTypes.UNKNOWN,
                'Failed to open the ticket configuration dashboard.',
            );
        }
    },
};

async function handlePanelMessage(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    const modal = new ModalBuilder()
        .setCustomId('ticket_cfg_panel_msg')
        .setTitle('📝 Edit Panel Message')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('panel_msg_input')
                    .setLabel('Panel Message')
                    .setStyle(TextInputStyle.Paragraph)
                    .setValue(
                        guildConfig.ticketPanelMessage ||
                        'Click the button below to create a support ticket.',
                    )
                    .setMaxLength(2000)
                    .setMinLength(1)
                    .setRequired(true)
                    .setPlaceholder('Click the button below to create a support ticket.'),
            ),
        );

    await selectInteraction.showModal(modal);

    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === 'ticket_cfg_panel_msg' && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const newMessage = submitted.fields.getTextInputValue('panel_msg_input').trim();
    guildConfig.ticketPanelMessage = newMessage;
    await setGuildConfig(client, guildId, guildConfig);

    const panelUpdated = await updateLivePanel(client, rootInteraction.guild, guildConfig, guildId);

    await submitted.reply({
        embeds: [
            successEmbed(
                '✅ Panel Message Updated',
                `The panel message has been updated.${panelUpdated ? '\nThe live ticket panel has also been refreshed.' : '\n> **Note:** The live panel could not be located. Use **Repost Panel** on the dashboard to restore it.'}`,
            ),
        ],
        flags: MessageFlags.Ephemeral,
    });

    await refreshDashboard(rootInteraction, guildConfig, guildId, client);
}

async function handlePanelBannerUpload(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    const modalId = 'ticket_cfg_panel_banner_file';
    await selectInteraction.showModal({
        custom_id: modalId,
        title: 'Set Ticket Banner Image',
        components: [
            {
                type: 18, // Label
                label: 'Upload banner image file',
                description: 'Drop file here or browse (.png, .jpg, .gif, .webp)',
                component: {
                    type: 19, // FileUpload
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

    let saved;
    try {
        saved = await saveWelcomeImageFromSource({
            guildId: `${guildId}_ticket_banner`,
            uploadedFile: attachment,
            baseDir: TICKET_ASSETS_DIR,
        });
    } catch (error) {
        await replyUserError(submitted, {
            type: ErrorTypes.CONFIGURATION,
            message: `Gagal menyimpan banner: ${error.message}`,
        });
        return;
    }

    guildConfig.ticketPanelBannerPath = saved.relativePath;
    guildConfig.ticketPanelBannerUrl = null;
    await setGuildConfig(client, guildId, guildConfig);

    const panelUpdated = await updateLivePanel(client, rootInteraction.guild, guildConfig, guildId);

    await submitted.reply({
        embeds: [
            successEmbed(
                '✅ Banner Image Updated',
                `Banner berhasil disimpan ke \`${saved.relativePath}\`.${panelUpdated ? '\nPanel ticket live sudah ikut diperbarui.' : '\n> **Note:** Panel live tidak ditemukan. Gunakan **Repost Panel** di dashboard.'}`,
            ),
        ],
        flags: MessageFlags.Ephemeral,
    });

    await refreshDashboard(rootInteraction, guildConfig, guildId, client);
}

async function handlePanelThumbnailUpload(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    const modalId = 'ticket_cfg_panel_thumb_file';
    await selectInteraction.showModal({
        custom_id: modalId,
        title: 'Set Ticket Thumbnail Image',
        components: [
            {
                type: 18, // Label
                label: 'Upload thumbnail image file',
                description: 'Drop file here or browse (.png, .jpg, .gif, .webp)',
                component: {
                    type: 19, // FileUpload
                    custom_id: 'thumb_file_upload',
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

    const attachment = submitted.fields?.getUploadedFiles?.('thumb_file_upload')?.first() ?? null;
    if (!attachment?.url) {
        await replyUserError(submitted, {
            type: ErrorTypes.VALIDATION,
            message: 'File gambar tidak terbaca. Pastikan kamu mengunggah file gambar yang valid.',
        });
        return;
    }

    let saved;
    try {
        saved = await saveWelcomeImageFromSource({
            guildId: `${guildId}_ticket_thumb`,
            uploadedFile: attachment,
            baseDir: TICKET_ASSETS_DIR,
        });
    } catch (error) {
        await replyUserError(submitted, {
            type: ErrorTypes.CONFIGURATION,
            message: `Gagal menyimpan thumbnail: ${error.message}`,
        });
        return;
    }

    guildConfig.ticketPanelThumbnailPath = saved.relativePath;
    guildConfig.ticketPanelThumbnailUrl = null;
    await setGuildConfig(client, guildId, guildConfig);

    const panelUpdated = await updateLivePanel(client, rootInteraction.guild, guildConfig, guildId);

    await submitted.reply({
        embeds: [
            successEmbed(
                '✅ Thumbnail Image Updated',
                `Thumbnail berhasil disimpan ke \`${saved.relativePath}\`.${panelUpdated ? '\nPanel ticket live sudah ikut diperbarui.' : '\n> **Note:** Panel live tidak ditemukan. Gunakan **Repost Panel** di dashboard.'}`,
            ),
        ],
        flags: MessageFlags.Ephemeral,
    });

    await refreshDashboard(rootInteraction, guildConfig, guildId, client);
}

async function handlePanelWeb(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    const modal = new ModalBuilder()
        .setCustomId('ticket_cfg_panel_web')
        .setTitle('🌐 Edit Website URL')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('panel_web_input')
                    .setLabel('Website / FAQ URL (kosongkan untuk hapus)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(guildConfig.ticketPanelWebUrl || '')
                    .setMaxLength(500)
                    .setRequired(false)
                    .setPlaceholder('https://website-kamu.com'),
            ),
        );

    await selectInteraction.showModal(modal);

    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === 'ticket_cfg_panel_web' && i.user.id === selectInteraction.user.id,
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

    guildConfig.ticketPanelWebUrl = newUrl || null;
    await setGuildConfig(client, guildId, guildConfig);

    const panelUpdated = await updateLivePanel(client, rootInteraction.guild, guildConfig, guildId);

    await submitted.reply({
        embeds: [
            successEmbed(
                '✅ Website URL Updated',
                `${newUrl ? `Website URL diubah menjadi:\n${newUrl}` : 'Website URL telah dihapus.'}${panelUpdated ? '\n\nPanel ticket live sudah ikut diperbarui.' : '\n\n> **Note:** Panel live tidak ditemukan. Gunakan **Repost Panel** di dashboard.'}`,
            ),
        ],
        flags: MessageFlags.Ephemeral,
    });

    await refreshDashboard(rootInteraction, guildConfig, guildId, client);
}

async function handleSingleButtonLabel(selectInteraction, rootInteraction, guildConfig, guildId, client, type) {
    const buttonMeta = {
        bug: { key: 'ticketButtonBugLabel', defaultLabel: 'Bug', title: '🐛 Edit Bug Button' },
        cheat: { key: 'ticketButtonCheatLabel', defaultLabel: 'Cheat', title: '🚨 Edit Cheat Button' },
    };

    const meta = buttonMeta[type];
    if (!meta) return;

    const modalId = `ticket_cfg_btn_${type}`;
    const currentVal = guildConfig[meta.key] || meta.defaultLabel;

    const modal = new ModalBuilder()
        .setCustomId(modalId)
        .setTitle(meta.title)
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('btn_label_input')
                    .setLabel('Button Label (max 80 characters)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(currentVal)
                    .setMaxLength(80)
                    .setMinLength(1)
                    .setRequired(true)
                    .setPlaceholder(meta.defaultLabel),
            ),
        );

    await selectInteraction.showModal(modal);

    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === modalId && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const newLabel = submitted.fields.getTextInputValue('btn_label_input').trim();
    guildConfig[meta.key] = newLabel;
    await setGuildConfig(client, guildId, guildConfig);

    const panelUpdated = await updateLivePanel(client, rootInteraction.guild, guildConfig, guildId);

    await submitted.reply({
        embeds: [
            successEmbed(
                '✅ Button Label Updated',
                `Label tombol **${meta.defaultLabel}** diubah menjadi \`${newLabel}\`.${panelUpdated ? '\nPanel ticket live sudah ikut diperbarui.' : '\n> **Note:** Panel live tidak ditemukan. Gunakan **Repost Panel** di dashboard.'}`,
            ),
        ],
        flags: MessageFlags.Ephemeral,
    });

    await refreshDashboard(rootInteraction, guildConfig, guildId, client);
}

async function handleStaffRole(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    await selectInteraction.deferUpdate();

    const roleSelect = new RoleSelectMenuBuilder()
        .setCustomId('ticket_cfg_staff_role')
        .setPlaceholder('Select the staff role...')
        .setMaxValues(1);

    const row = new ActionRowBuilder().addComponents(roleSelect);

    await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('🛡️ Change Staff Role')
                .setDescription(
                    `**Current:** ${guildConfig.ticketStaffRoleId ? `<@&${guildConfig.ticketStaffRoleId}>` : '`Not set`'}\n\nSelect the role that should have staff access to manage tickets.`,
                )
                .setColor(getColor('info')),
        ],
        components: [row],
        flags: MessageFlags.Ephemeral,
    });

    const roleCollector = rootInteraction.channel.createMessageComponentCollector({
        componentType: ComponentType.RoleSelect,
        filter: i => i.user.id === selectInteraction.user.id && i.customId === 'ticket_cfg_staff_role',
        time: 60_000,
        max: 1,
    });

    roleCollector.on('collect', async roleInteraction => {
        await roleInteraction.deferUpdate();
        const role = roleInteraction.roles.first();
        guildConfig.ticketStaffRoleId = role.id;
        await setGuildConfig(client, guildId, guildConfig);

        await roleInteraction.followUp({
            embeds: [successEmbed('Staff Role Updated', `Staff role set to ${role}.`)],
            flags: MessageFlags.Ephemeral,
        });

        await refreshDashboard(rootInteraction, guildConfig, guildId, client);
    });

    roleCollector.on('end', (collected, reason) => {
        if (reason === 'time' && collected.size === 0) {
            replyUserError(selectInteraction, {
                type: ErrorTypes.RATE_LIMIT,
                message: 'No role was selected. The staff role was not changed.',
            }).catch(() => {});
        }
    });
}

async function handleOpenCategory(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    await selectInteraction.deferUpdate();

    const channelSelect = new ChannelSelectMenuBuilder()
        .setCustomId('ticket_cfg_open_cat')
        .setPlaceholder('Select a category...')
        .addChannelTypes(ChannelType.GuildCategory)
        .setMaxValues(1);

    await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('📁 Change Open Tickets Category')
                .setDescription(
                    `**Current:** ${guildConfig.ticketCategoryId ? `<#${guildConfig.ticketCategoryId}>` : '`Not set`'}\n\nSelect the category where new tickets will be created.`,
                )
                .setColor(getColor('info')),
        ],
        components: [new ActionRowBuilder().addComponents(channelSelect)],
        flags: MessageFlags.Ephemeral,
    });

    const catCollector = rootInteraction.channel.createMessageComponentCollector({
        componentType: ComponentType.ChannelSelect,
        filter: i => i.user.id === selectInteraction.user.id && i.customId === 'ticket_cfg_open_cat',
        time: 60_000,
        max: 1,
    });

    catCollector.on('collect', async catInteraction => {
        await catInteraction.deferUpdate();
        const category = catInteraction.channels.first();
        guildConfig.ticketCategoryId = category.id;
        await setGuildConfig(client, guildId, guildConfig);

        await catInteraction.followUp({
            embeds: [
                successEmbed(
                    'Open Category Updated',
                    `New tickets will now be created in **${category.name}**.`,
                ),
            ],
            flags: MessageFlags.Ephemeral,
        });

        await refreshDashboard(rootInteraction, guildConfig, guildId, client);
    });

    catCollector.on('end', (collected, reason) => {
        if (reason === 'time' && collected.size === 0) {
            replyUserError(selectInteraction, {
                type: ErrorTypes.RATE_LIMIT,
                message: 'No category was selected. The setting was not changed.',
            }).catch(() => {});
        }
    });
}

async function handleClosedCategory(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    await selectInteraction.deferUpdate();

    const channelSelect = new ChannelSelectMenuBuilder()
        .setCustomId('ticket_cfg_closed_cat')
        .setPlaceholder('Select a category...')
        .addChannelTypes(ChannelType.GuildCategory)
        .setMaxValues(1);

    await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('📂 Change Closed Tickets Category')
                .setDescription(
                    `**Current:** ${guildConfig.ticketClosedCategoryId ? `<#${guildConfig.ticketClosedCategoryId}>` : '`Not set`'}\n\nSelect the category where closed tickets will be moved.`,
                )
                .setColor(getColor('info')),
        ],
        components: [new ActionRowBuilder().addComponents(channelSelect)],
        flags: MessageFlags.Ephemeral,
    });

    const catCollector = rootInteraction.channel.createMessageComponentCollector({
        componentType: ComponentType.ChannelSelect,
        filter: i => i.user.id === selectInteraction.user.id && i.customId === 'ticket_cfg_closed_cat',
        time: 60_000,
        max: 1,
    });

    catCollector.on('collect', async catInteraction => {
        await catInteraction.deferUpdate();
        const category = catInteraction.channels.first();
        guildConfig.ticketClosedCategoryId = category.id;
        await setGuildConfig(client, guildId, guildConfig);

        await catInteraction.followUp({
            embeds: [
                successEmbed(
                    'Closed Category Updated',
                    `Closed tickets will now be moved to **${category.name}**.`,
                ),
            ],
            flags: MessageFlags.Ephemeral,
        });

        await refreshDashboard(rootInteraction, guildConfig, guildId, client);
    });

    catCollector.on('end', (collected, reason) => {
        if (reason === 'time' && collected.size === 0) {
            replyUserError(selectInteraction, {
                type: ErrorTypes.RATE_LIMIT,
                message: 'No category was selected. The setting was not changed.',
            }).catch(() => {});
        }
    });
}

async function handleMaxTickets(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    const modal = new ModalBuilder()
        .setCustomId('ticket_cfg_max_tickets')
        .setTitle('Set Max Tickets per User')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('max_tickets_input')
                    .setLabel('Max Open Tickets (1–10)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(String(guildConfig.maxTicketsPerUser || 3))
                    .setMaxLength(2)
                    .setMinLength(1)
                    .setRequired(true)
                    .setPlaceholder('3'),
            ),
        );

    await selectInteraction.showModal(modal);

    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === 'ticket_cfg_max_tickets' && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const raw = submitted.fields.getTextInputValue('max_tickets_input').trim();
    const newMax = parseInt(raw, 10);

    if (Number.isNaN(newMax) || newMax < 1 || newMax > 10) {
        await replyUserError(submitted, {
            type: ErrorTypes.VALIDATION,
            message: 'Max tickets must be a whole number between **1** and **10**.',
        });
        return;
    }

    guildConfig.maxTicketsPerUser = newMax;
    await setGuildConfig(client, guildId, guildConfig);

    await submitted.reply({
        embeds: [
            successEmbed(
                'Max Tickets Updated',
                `Users can now have at most **${newMax}** open ticket${newMax !== 1 ? 's' : ''} at a time.`,
            ),
        ],
        flags: MessageFlags.Ephemeral,
    });

    await refreshDashboard(rootInteraction, guildConfig, guildId, client);
}

async function handleDmOnClose(btnInteraction, rootInteraction, guildConfig, guildId, client) {
    await btnInteraction.deferUpdate();
    const newState = guildConfig.dmOnClose === false;
    guildConfig.dmOnClose = newState;
    await setGuildConfig(client, guildId, guildConfig);

    await btnInteraction.followUp({
        embeds: [
            successEmbed(
                'DM on Close Updated',
                `Users will **${newState ? 'now' : 'no longer'}** receive a DM when their ticket is closed.`,
            ),
        ],
        flags: MessageFlags.Ephemeral,
    });

    await refreshDashboard(rootInteraction, guildConfig, guildId, client);
}

async function handleLogsChannel(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    await selectInteraction.deferUpdate();

    const channelSelect = new ChannelSelectMenuBuilder()
        .setCustomId('ticket_cfg_logs_channel')
        .setPlaceholder('Select a channel...')
        .addChannelTypes(ChannelType.GuildText)
        .setMaxValues(1);

    await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('🎫 Select Ticket Logs Channel')
                .setDescription('Choose where ticket feedback, lifecycle events (open, close, claim, etc.), and other logs will be sent.')
                .setColor(getColor('info')),
        ],
        components: [new ActionRowBuilder().addComponents(channelSelect)],
        flags: MessageFlags.Ephemeral,
    });

    const collector = rootInteraction.channel.createMessageComponentCollector({
        componentType: ComponentType.ChannelSelect,
        filter: i => i.user.id === selectInteraction.user.id && i.customId === 'ticket_cfg_logs_channel',
        time: 60_000,
        max: 1,
    });

    collector.on('collect', async channelInteraction => {
        await channelInteraction.deferUpdate();
        const channel = channelInteraction.channels.first();
        guildConfig.ticketLogsChannelId = channel.id;
        await setGuildConfig(client, guildId, guildConfig);

        await channelInteraction.followUp({
            embeds: [successEmbed('Logs Channel Updated', `Ticket logs will be sent to ${channel}`)],
            flags: MessageFlags.Ephemeral,
        });

        await refreshDashboard(rootInteraction, guildConfig, guildId, client);
    });

    collector.on('end', (collected, reason) => {
        if (reason === 'time' && collected.size === 0) {
            replyUserError(selectInteraction, {
                type: ErrorTypes.RATE_LIMIT,
                message: 'No channel selected. No changes were made.',
            }).catch(() => {});
        }
    });
}

async function handleTranscriptChannel(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    await selectInteraction.deferUpdate();

    const channelSelect = new ChannelSelectMenuBuilder()
        .setCustomId('ticket_cfg_transcript_channel')
        .setPlaceholder('Select a channel...')
        .addChannelTypes(ChannelType.GuildText)
        .setMaxValues(1);

    await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('📜 Select Transcript Channel')
                .setDescription('Choose where auto-generated transcripts will be sent when tickets are deleted.')
                .setColor(getColor('info')),
        ],
        components: [new ActionRowBuilder().addComponents(channelSelect)],
        flags: MessageFlags.Ephemeral,
    });

    const collector = rootInteraction.channel.createMessageComponentCollector({
        componentType: ComponentType.ChannelSelect,
        filter: i => i.user.id === selectInteraction.user.id && i.customId === 'ticket_cfg_transcript_channel',
        time: 60_000,
        max: 1,
    });

    collector.on('collect', async channelInteraction => {
        await channelInteraction.deferUpdate();
        const channel = channelInteraction.channels.first();
        guildConfig.ticketTranscriptChannelId = channel.id;
        await setGuildConfig(client, guildId, guildConfig);

        await channelInteraction.followUp({
            embeds: [successEmbed('Transcript Channel Updated', `Transcripts will be sent to ${channel}`)],
            flags: MessageFlags.Ephemeral,
        });

        await refreshDashboard(rootInteraction, guildConfig, guildId, client);
    });

    collector.on('end', (collected, reason) => {
        if (reason === 'time' && collected.size === 0) {
            replyUserError(selectInteraction, {
                type: ErrorTypes.RATE_LIMIT,
                message: 'No channel selected. No changes were made.',
            }).catch(() => {});
        }
    });
}

async function handleCheckUser(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    await selectInteraction.deferUpdate();

    const userSelect = new UserSelectMenuBuilder()
        .setCustomId('ticket_cfg_check_user')
        .setPlaceholder('Select a user to check...')
        .setMaxValues(1);

    const row = new ActionRowBuilder().addComponents(userSelect);

    await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('Check User Tickets')
                .setDescription('Select a user to view their current open ticket count.')
                .setColor(getColor('info')),
        ],
        components: [row],
        flags: MessageFlags.Ephemeral,
    });

    const userCollector = rootInteraction.channel.createMessageComponentCollector({
        componentType: ComponentType.UserSelect,
        filter: i => i.user.id === selectInteraction.user.id && i.customId === 'ticket_cfg_check_user',
        time: 60_000,
        max: 1,
    });

    userCollector.on('collect', async userInteraction => {
        await userInteraction.deferUpdate();
        const targetUser = userInteraction.users.first();
        const maxTickets = guildConfig.maxTicketsPerUser || 3;
        const openCount = await getUserTicketCount(guildId, targetUser.id);
        const atLimit = openCount >= maxTickets;

        await userInteraction.followUp({
            embeds: [
                new EmbedBuilder()
                    .setTitle(`Ticket Check — ${targetUser.username}`)
                    .setDescription(
                        `**Open Tickets:** ${openCount} / ${maxTickets}\n` +
                        `**Remaining:** ${Math.max(0, maxTickets - openCount)}\n\n` +
                        (atLimit ? '⚠️ This user has reached their ticket limit.' : '✅ This user can still open more tickets.'),
                    )
                    .setColor(atLimit ? getColor('error') : getColor('success'))
                    .setThumbnail(targetUser.displayAvatarURL({ size: 64 }))
                    .setTimestamp(),
            ],
            flags: MessageFlags.Ephemeral,
        });
    });

    userCollector.on('end', (collected, reason) => {
        if (reason === 'time' && collected.size === 0) {
            replyUserError(selectInteraction, {
                type: ErrorTypes.RATE_LIMIT,
                message: 'No user was selected.',
            }).catch(() => {});
        }
    });
}

async function handleRepostPanel(btnInteraction, rootInteraction, guildConfig, guildId, client) {
    await btnInteraction.deferUpdate();

    const sentPanel = await repostTicketPanel(client, rootInteraction.guild, guildConfig, guildId);

    await btnInteraction.followUp({
        embeds: [
            successEmbed(
                'Panel Reposted',
                `Old ticket panel removed and a new panel was posted in <#${guildConfig.ticketPanelChannelId}>.${sentPanel.url ? `\n[Open panel message](${sentPanel.url})` : ''}`,
            ),
        ],
        flags: MessageFlags.Ephemeral,
    }).catch(() => {});

    await refreshDashboard(rootInteraction, guildConfig, guildId, client);
}

async function handleDeleteSystem(btnInteraction, rootInteraction, guildConfig, guildId, client) {
    const deleteModal = new ModalBuilder()
        .setCustomId('ticket_delete_confirm_modal')
        .setTitle('Delete Ticket System')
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
            filter: i => i.customId === 'ticket_delete_confirm_modal' && i.user.id === btnInteraction.user.id,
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
        'ticketPanelChannelId',
        'ticketPanelMessageId',
        'ticketStaffRoleId',
        'ticketCategoryId',
        'ticketClosedCategoryId',
        'ticketPanelMessage',
        'ticketPanelBannerUrl',
        'ticketPanelBannerPath',
        'ticketPanelThumbnailUrl',
        'ticketPanelThumbnailPath',
        'ticketPanelWebUrl',
        'ticketButtonLabel',
        'ticketButtonBugLabel',
        'ticketButtonCheatLabel',
        'maxTicketsPerUser',
        'dmOnClose',
    ];

    if (guildConfig.ticketPanelChannelId) {
        try {
            const panelChannel = await client.guilds.cache.get(guildId)?.channels.fetch(guildConfig.ticketPanelChannelId).catch(() => null);
            if (panelChannel) {
                if (guildConfig.ticketPanelMessageId) {
                    const panelMessage = await panelChannel.messages.fetch(guildConfig.ticketPanelMessageId).catch(() => null);
                    if (panelMessage) await panelMessage.delete().catch(() => {});
                } else {
                    const messages = await panelChannel.messages.fetch({ limit: 50 }).catch(() => null);
                    if (messages) {
                        const found = messages.find(m => m.author.id === client.user.id && messageHasButtonCustomId(m, 'create_ticket'));
                        if (found) await found.delete().catch(() => {});
                    }
                }
            }
        } catch (panelDeleteError) {
            logger.warn('Could not delete ticket panel message:', panelDeleteError.message);
        }
    }

    try {
        const { pgConfig } = await import('../../../config/database/postgres.js');
        if (client.db?.db?.pool && typeof client.db.db.isAvailable === 'function' && client.db.db.isAvailable()) {
            await client.db.db.pool.query(`DELETE FROM ${pgConfig.tables.tickets} WHERE guild_id = $1`, [guildId]);
        }
    } catch (ticketDeleteError) {
        logger.warn('Could not clear ticket records from database:', ticketDeleteError.message);
    }

    for (const key of keysToDelete) {
        delete guildConfig[key];
    }

    await setGuildConfig(client, guildId, guildConfig);

    await submitted.followUp({
        embeds: [
            successEmbed(
                '✅ Ticket System Deleted',
                'All ticket system configuration has been cleared. Run `/ticket setup` to set it up again.',
            ),
        ],
        flags: MessageFlags.Ephemeral,
    });

    await InteractionHelper.safeEditReply(rootInteraction, {
        embeds: [
            new EmbedBuilder()
                .setTitle('Ticket System Deleted')
                .setDescription('The ticket system configuration has been cleared.')
                .setColor(getColor('error'))
                .setTimestamp(),
        ],
        components: [],
    }).catch(() => {});
}
