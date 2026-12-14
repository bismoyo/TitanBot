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
import { successEmbed, infoEmbed } from '../../../utils/embeds.js';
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

function isValidHttpUrl(value) {
    if (!value) return false;
    try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
        return false;
    }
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
    if (!messageId || guildConfig.ticketPanelMessageId === messageId) return;
    guildConfig.ticketPanelMessageId = messageId;
    if (client.db) {
        await setGuildConfig(client, guildId, guildConfig);
    }
}

export function buildTicketPanelPayload(config) {
    const description =
        config.ticketPanelMessage ||
        'Here you can contact our staff team by clicking one of the buttons below. This will open a private ticket channel where you can explain your issue — please provide as much detail as possible so we can assist you efficiently.';

    const containerComponents = [];

    if (isValidHttpUrl(config.ticketPanelBannerUrl)) {
        containerComponents.push({
            type: 12, // Media Gallery (Banner)
            items: [
                {
                    media: {
                        url: config.ticketPanelBannerUrl,
                    },
                },
            ],
        });
    }

    containerComponents.push(
        {
            type: 10, // Text Display
            content: [
                '## Ticket System',
                description,
                '',
                '-# Opening tickets without a valid reason may result in a warning.',
            ].join('\n'),
        },
        {
            type: 14, // Separator (garis pemisah tipis selalu tampil seperti guildMemberAdd)
            divider: true,
            spacing: 1,
        },
    );

    if (isValidHttpUrl(config.ticketPanelWebUrl)) {
        containerComponents.push(
            {
                type: 9, // Section (Teks + Tombol Link Kanan)
                components: [
                    {
                        type: 10,
                        content: 'Solve common problems instantly before opening a ticket.',
                    },
                ],
                accessory: {
                    type: ComponentType.Button,
                    style: ButtonStyle.Link,
                    label: 'Known Issues',
                    url: config.ticketPanelWebUrl,
                },
            },
            {
                type: 14, // Separator pemisah sebelum tombol kategori
                divider: true,
                spacing: 1,
            },
        );
    }

    containerComponents.push({
        type: ComponentType.ActionRow,
        components: [
            {
                type: ComponentType.Button,
                style: ButtonStyle.Success, // Hijau
                label: config.ticketButtonDonationLabel || 'Donation',
                emoji: { name: '💎' },
                custom_id: 'create_ticket:type:donation',
            },
            {
                type: ComponentType.Button,
                style: ButtonStyle.Primary, // Biru
                label: config.ticketButtonBugLabel || 'Bug',
                emoji: { name: '🐛' },
                custom_id: 'create_ticket:type:bug',
            },
            {
                type: ComponentType.Button,
                style: ButtonStyle.Danger, // Merah
                label: config.ticketButtonCheatLabel || 'Cheat',
                emoji: { name: '🚨' },
                custom_id: 'create_ticket:type:cheat',
            },
        ],
    });

    return {
        flags: 1 << 15, // MessageFlags.IsComponentsV2
        components: [
            {
                type: 17, // Container
                components: containerComponents,
            },
        ],
    };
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

    const sentPanel = await channel.send(buildTicketPanelPayload(guildConfig));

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

    const btnDonation = config.ticketButtonDonationLabel || 'Donation';
    const btnBug = config.ticketButtonBugLabel || 'Bug';
    const btnCheat = config.ticketButtonCheatLabel || 'Cheat';
    const btnLabel = `\`${btnDonation}\` • \`${btnBug}\` • \`${btnCheat}\``;

    const bannerUrlVal = isValidHttpUrl(config.ticketPanelBannerUrl)
        ? `[View Banner](${config.ticketPanelBannerUrl})`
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
            { name: 'Banner URL', value: bannerUrlVal, inline: true },
            { name: 'Website URL', value: webUrlVal, inline: true },
            { name: 'Max Tickets/User', value: String(config.maxTicketsPerUser || 3), inline: true },
            { name: 'DM on Close', value: config.dmOnClose !== false ? 'Enabled' : 'Disabled', inline: true },
            { name: '\u200B', value: '\u200B', inline: true },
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
                .setLabel('Edit Website URL')
                .setDescription('Set or clear the Known Issues / Website link button')
                .setValue('panel_web')
                .setEmoji('🌐'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Edit Button 1 (Donation)')
                .setDescription('Change the label of the Donation button')
                .setValue('button_donation')
                .setEmoji('💎'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Edit Button 2 (Bug)')
                .setDescription('Change the label of the Bug button')
                .setValue('button_bug')
                .setEmoji('🐛'),
            new StringSelectMenuOptionBuilder()
                .setLabel('Edit Button 3 (Cheat)')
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
            new StringSelectMenuOptionBuilder
