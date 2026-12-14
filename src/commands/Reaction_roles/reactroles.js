import fs from 'node:fs/promises';
import path from 'node:path';
import { getColor } from '../../config/bot.js';
import {
    SlashCommandBuilder,
    PermissionFlagsBits,
    ChannelType,
    ActionRowBuilder,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    RoleSelectMenuBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags,
    ComponentType,
    EmbedBuilder,
    LabelBuilder,
    CheckboxBuilder,
    TextDisplayBuilder,
    AttachmentBuilder,
} from 'discord.js';
import { createEmbed, successEmbed, infoEmbed, warningEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { createError, TitanBotError, ErrorTypes, replyUserError } from '../../utils/errorHandler.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { createReactionRoleMessage, hasDangerousPermissions, getAllReactionRoleMessages, deleteReactionRoleMessage } from '../../services/reactionRoleService.js';
import { logEvent, EVENT_TYPES } from '../../services/loggingService.js';
import {
    getReactionRolePanelStatus,
    formatPanelStatusField,
} from '../../utils/panelStatus.js';
import { startDashboardSession } from '../../utils/dashboardSession.js';
import { getReactionRoleKey } from '../../utils/database/keys.js';

const DASHBOARD_EPHEMERAL = MessageFlags.Ephemeral;
const SELECT_OPTION_LABEL_LIMIT = 100;
const SELECT_OPTION_DESCRIPTION_LIMIT = 100;
const ASSIGN_ROLE_PANEL_COLOR = '#3498db';
const BANNER_UPLOAD_DIR = path.resolve(process.cwd(), 'data', 'reaction-role-banners');
const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

function truncateText(value, maxLength) {
    const text = String(value ?? '');
    return text.length > maxLength ? text.substring(0, maxLength) : text;
}

function buildRolePanelDescription(baseDescription, roles) {
    const cleanDesc = String(baseDescription ?? '').trim();
    const roleLines = roles.map(role => `• ${role}`).join('\n');
    return `${cleanDesc}\n\n**Available Roles**\n${roleLines}`;
}

function isValidHttpUrl(value) {
    if (!value) return false;
    try {
        const parsed = new URL(String(value).trim());
        return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
        return false;
    }
}

function isFooterEnabled(panelData, discordMsg) {
    if (typeof panelData?.footerEnabled === 'boolean') {
        return panelData.footerEnabled;
    }
    return Boolean(discordMsg?.embeds?.[0]?.footer?.text);
}

function getSafeBannerFileName(panelData) {
    const raw = String(panelData?.bannerFile || '').trim();
    if (!raw) return null;
    const base = path.basename(raw);
    const ext = path.extname(base).toLowerCase();
    if (!ALLOWED_IMAGE_EXTS.has(ext)) return null;
    return base;
}

async function saveBannerAttachmentToDisk(guildId, messageId, attachment) {
    const origName = path.basename(attachment.name || 'banner.png');
    const rawExt = path.extname(origName).toLowerCase();
    const ext = ALLOWED_IMAGE_EXTS.has(rawExt) ? rawExt : '.png';
    const fileName = `rr_${guildId}_${messageId}_${Date.now()}${ext}`;

    await fs.mkdir(BANNER_UPLOAD_DIR, { recursive: true });
    const fullPath = path.join(BANNER_UPLOAD_DIR, fileName);

    const response = await fetch(attachment.url);
    if (!response.ok) {
        throw new Error(`Failed to download uploaded banner: HTTP ${response.status}`);
    }
    const arrayBuffer = await response.arrayBuffer();
    await fs.writeFile(fullPath, Buffer.from(arrayBuffer));

    return fileName;
}

async function deleteBannerFileIfExists(fileName) {
    const safeName = getSafeBannerFileName({ bannerFile: fileName });
    if (!safeName) return;
    await fs.unlink(path.join(BANNER_UPLOAD_DIR, safeName)).catch(() => {});
}

async function buildBannerFilesAndTarget(panelData, fallbackImageUrl = '') {
    const safeFileName = getSafeBannerFileName(panelData);
    if (safeFileName) {
        const filePath = path.join(BANNER_UPLOAD_DIR, safeFileName);
        try {
            const buffer = await fs.readFile(filePath);
            return {
                files: [new AttachmentBuilder(buffer, { name: safeFileName })],
                imageTarget: `attachment://${safeFileName}`,
            };
        } catch {
            // File missing on disk; fall back to URL if available
        }
    }

    const urlCandidate = panelData?.bannerUrl !== undefined
        ? String(panelData.bannerUrl || '').trim()
        : String(fallbackImageUrl || '').trim();

    if (isValidHttpUrl(urlCandidate)) {
        return {
            files: [],
            imageTarget: urlCandidate,
        };
    }

    return {
        files: [],
        imageTarget: null,
    };
}

function applyPanelVisuals(embed, guild, { imageTarget = undefined, footerEnabled = true } = {}) {
    if (footerEnabled) {
        const guildIconUrl = guild?.iconURL({ size: 128, extension: 'png' }) || undefined;
        embed
            .setFooter({
                text: guild?.name || 'Server',
                iconURL: guildIconUrl,
            })
            .setTimestamp();
    } else {
        embed
            .setFooter(null)
            .setTimestamp(null);
    }

    if (imageTarget !== undefined) {
        embed.setImage(imageTarget || null);
    }

    return embed;
}

async function persistPanelData(client, guildId, panelData) {
    if (!client?.db || !guildId || !panelData?.messageId) return;
    const key = getReactionRoleKey(guildId, panelData.messageId);
    await client.db.set(key, panelData);
}

export default {
    data: new SlashCommandBuilder()
        .setName('reactroles')
        .setDescription('Manage reaction role assignments')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addSubcommand(subcommand =>
            subcommand
                .setName('setup')
                .setDescription('Set up a new reaction role panel')
                .addChannelOption(option =>
                    option.setName('channel')
                        .setDescription('The channel to send the reaction role message to')
                        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
                        .setRequired(true)
                )
                .addStringOption(option =>
                    option.setName('title')
                        .setDescription('Title for the reaction role panel')
                        .setRequired(true)
                )
                .addStringOption(option =>
                    option.setName('description')
                        .setDescription('Description for the reaction role panel')
                        .setRequired(true)
                )
                .addRoleOption(option =>
                    option.setName('role1')
                        .setDescription('First role to add')
                        .setRequired(true)
                )
                .addRoleOption(option =>
                    option.setName('role2')
                        .setDescription('Second role to add')
                        .setRequired(false)
                )
                .addRoleOption(option =>
                    option.setName('role3')
                        .setDescription('Third role to add')
                        .setRequired(false)
                )
                .addRoleOption(option =>
                    option.setName('role4')
                        .setDescription('Fourth role to add')
                        .setRequired(false)
                )
                .addRoleOption(option =>
                    option.setName('role5')
                        .setDescription('Fifth role to add')
                        .setRequired(false)
                )
        )
        .addSubcommand(subcommand =>
            subcommand
                .setName('dashboard')
                .setDescription('Manage and configure your reaction role panels')
                .addStringOption(option =>
                    option
                        .setName('panel')
                        .setDescription('Select a reaction role panel to manage')
                        .setRequired(false)
                        .setAutocomplete(true)
                )
        )
        .addSubcommand(subcommand =>
            subcommand
                .setName('resetcooldown')
                .setDescription('Reset reaction role switch cooldown for a specific member')
                .addUserOption(option =>
                    option
                        .setName('member')
                        .setDescription('The member whose reaction role cooldown will be reset')
                        .setRequired(true)
                )
        ),

    async execute(interaction) {
        const subcommand = interaction.options.getSubcommand();

        if (subcommand === 'setup') {
            await handleSetup(interaction);
        } else if (subcommand === 'dashboard') {
            const selectedPanelId = interaction.options.getString('panel');
            await handleDashboard(interaction, selectedPanelId);
        } else if (subcommand === 'resetcooldown') {
            await handleResetCooldown(interaction);
        }
    },

    async autocomplete(interaction) {
        if (interaction.commandName !== 'reactroles') return;
        if (interaction.options.getSubcommand() !== 'dashboard') return;

        // Autocomplete must respond within 3s. Build choices from stored panel data and
        // cached channels/messages only — no network fetches — to avoid DiscordAPIError 10062.
        try {
            const guildId = interaction.guild.id;
            const client = interaction.client;
            const guild = interaction.guild;

            let panels;
            try {
                panels = await getAllReactionRoleMessages(client, guildId);
            } catch {
                await interaction.respond([]).catch(() => {});
                return;
            }

            if (!panels?.length) {
                await interaction.respond([]).catch(() => {});
                return;
            }

            const choices = [];
            for (const panel of panels) {
                if (!panel.messageId || !panel.channelId) continue;

                const channel = guild.channels.cache.get(panel.channelId);
                if (!channel) continue;

                const cachedTitle = channel.messages?.cache?.get(panel.messageId)?.embeds?.[0]?.title;
                const roleCount = Array.isArray(panel.roles) ? panel.roles.length : 0;
                const label = cachedTitle
                    ? `${cachedTitle} (#${channel.name})`
                    : `#${channel.name} · ${roleCount} role${roleCount === 1 ? '' : 's'}`;

                choices.push({ name: label.substring(0, 100), value: panel.messageId });
                if (choices.length >= 25) break;
            }

            await interaction.respond(choices).catch(() => {});
        } catch {
            await interaction.respond([]).catch(() => {});
        }
    }
};

async function handleSetup(interaction) {
    const deferSuccess = await InteractionHelper.safeDefer(interaction);
    if (!deferSuccess) return;

    logger.info(`Reaction role setup initiated by ${interaction.user.tag} in guild ${interaction.guild.name}`);

    const channel = interaction.options.getChannel('channel');
    const title = interaction.options.getString('title');
    const description = interaction.options.getString('description');

    if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) {
        throw createError(
            `Invalid channel type: ${channel.type}`,
            ErrorTypes.VALIDATION,
            'Please select a text or announcement channel.',
            { channelType: channel.type }
        );
    }

    if (!interaction.guild.members.me.permissions.has(PermissionFlagsBits.ManageRoles)) {
        throw createError(
            'Bot missing ManageRoles permission',
            ErrorTypes.PERMISSION,
            'I need the "Manage Roles" permission to set up reaction roles.',
            { permission: 'ManageRoles' }
        );
    }

    if (!channel.permissionsFor(interaction.guild.members.me).has(PermissionFlagsBits.SendMessages)) {
        throw createError(
            `Bot cannot send messages in ${channel.name}`,
            ErrorTypes.PERMISSION,
            `I don't have permission to send messages in ${channel}.`,
            { channelId: channel.id }
        );
    }

    const existingPanels = await getAllReactionRoleMessages(interaction.client, interaction.guildId);
    if (existingPanels && existingPanels.length >= 5) {
        throw createError(
            'Panel limit reached',
            ErrorTypes.VALIDATION,
            'Your guild has reached the maximum of 5 reaction role panels. Delete an existing panel to create a new one.',
            { maxPanels: 5, currentPanels: existingPanels.length }
        );
    }

    const roles = [];
    const roleValidationErrors = [];
    const seenRoleIds = new Set();

    for (let i = 1; i <= 5; i++) {
        const role = interaction.options.getRole(`role${i}`);
        if (role) {
            if (seenRoleIds.has(role.id)) {
                roleValidationErrors.push(`**${role.name}** - This role was selected more than once`);
                continue;
            }

            if (role.position >= interaction.guild.members.me.roles.highest.position) {
                roleValidationErrors.push(`**${role.name}** - My bot's role is positioned lower than this role in your server's role hierarchy and cannot assign it`);
                continue;
            }

            if (hasDangerousPermissions(role)) {
                roleValidationErrors.push(`**${role.name}** - This role has dangerous permissions (Administrator, Manage Server, etc.)`);
                continue;
            }

            if (role.managed) {
                roleValidationErrors.push(`**${role.name}** - This is a managed role (integration/bot role)`);
                continue;
            }

            if (role.id === interaction.guild.id) {
                roleValidationErrors.push(`**${role.name}** - Cannot use the @everyone role`);
                continue;
            }

            seenRoleIds.add(role.id);
            roles.push(role);
        }
    }

    if (roleValidationErrors.length > 0) {
        const errorMsg = `The following roles cannot be added:\n${roleValidationErrors.join('\n')}`;

        if (roles.length === 0) {
            throw createError(
                'No valid roles provided',
                ErrorTypes.VALIDATION,
                errorMsg,
                { errors: roleValidationErrors }
            );
        }

        await interaction.followUp({
            embeds: [warningEmbed('Role Validation Warning', errorMsg)],
            flags: MessageFlags.Ephemeral
        });
    }

    if (roles.length < 1) {
        throw createError(
            'No roles provided',
            ErrorTypes.VALIDATION,
            'You must provide at least one valid role.',
            {}
        );
    }

    const row = new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
            .setCustomId('reaction_roles')
            .setPlaceholder('Select your roles')
            .setMinValues(0)
            .setMaxValues(1)
            .addOptions(
                roles.map(role => ({
                    label: truncateText(role.name, SELECT_OPTION_LABEL_LIMIT),
                    description: truncateText(`Select or remove ${role.name}`, SELECT_OPTION_DESCRIPTION_LIMIT),
                    value: role.id,
                }))
            )
    );

    const panelEmbed = applyPanelVisuals(
        new EmbedBuilder()
            .setTitle(title)
            .setDescription(buildRolePanelDescription(description, roles))
            .setColor(ASSIGN_ROLE_PANEL_COLOR),
        interaction.guild,
        { imageTarget: null, footerEnabled: true },
    );

    const message = await channel.send({
        embeds: [panelEmbed],
        components: [row]
    });

    const roleIds = roles.map(role => role.id);
    try {
        await createReactionRoleMessage(
            interaction.client,
            interaction.guildId,
            channel.id,
            message.id,
            roleIds
        );
        const savedPanel = await interaction.client.db.get(getReactionRoleKey(interaction.guildId, message.id));
        if (savedPanel && typeof savedPanel === 'object') {
            savedPanel.footerEnabled = true;
            savedPanel.bannerUrl = '';
            savedPanel.bannerFile = '';
            await persistPanelData(interaction.client, interaction.guildId, savedPanel);
        }
    } catch (saveError) {
        // The panel is already posted but its data failed to persist, so the dropdown
        // would not work. Remove the orphaned message before surfacing the error.
        await message.delete().catch(() => {});
        throw saveError;
    }

    logger.info(`Reaction role message created: ${message.id} with ${roles.length} roles by ${interaction.user.tag}`);

    try {
        await logEvent({
            client: interaction.client,
            guildId: interaction.guildId,
            eventType: EVENT_TYPES.REACTION_ROLE_CREATE,
            data: {
                description: `Reaction role panel created by ${interaction.user.tag}`,
                userId: interaction.user.id,
                channelId: channel.id,
                fields: [
                    {
                        name: 'Title',
                        value: title,
                        inline: false
                    },
                    {
                        name: 'Channel',
                        value: channel.toString(),
                        inline: true
                    },
                    {
                        name: 'Roles',
                        value: `${roles.length} roles`,
                        inline: true
                    },
                    {
                        name: 'Role List',
                        value: roles.map(r => r.toString()).join(','),
                        inline: false
                    },
                    {
                        name: 'Message Link',
                        value: message.url,
                        inline: false
                    }
                ]
            }
        });
    } catch (logError) {
        logger.warn('Failed to log reaction role creation:', logError);
    }

    await InteractionHelper.safeEditReply(interaction, {
        embeds: [successEmbed('Success', `✅ Reaction role panel created in ${channel}!\n\n${message.url}`)]
    });
}

async function fetchPanelDiscordMessage(guild, panelData) {
    try {
        const channel = guild.channels.cache.get(panelData.channelId);
        if (!channel) return null;
        return await channel.messages.fetch(panelData.messageId).catch(() => null);
    } catch {
        return null;
    }
}

async function rebuildLivePanelMessage(guild, panelData) {
    try {
        const channel = guild.channels.cache.get(panelData.channelId);
        if (!channel) return;
        const msg = await channel.messages.fetch(panelData.messageId).catch(() => null);
        if (!msg || !msg.embeds[0]) return;

        const roleObjects = panelData.roles
            .map(id => guild.roles.cache.get(id))
            .filter(Boolean);

        if (roleObjects.length === 0) return;

        const currentEmbed = msg.embeds[0];
        const rawDesc = (currentEmbed.description || '').split('\n\n**Available Roles**')[0] || '';
        const { files, imageTarget } = await buildBannerFilesAndTarget(
            panelData,
            currentEmbed.image?.url || '',
        );
        const effectiveFooter = isFooterEnabled(panelData, msg);

        const updatedEmbed = applyPanelVisuals(
            EmbedBuilder.from(currentEmbed)
                .setDescription(buildRolePanelDescription(rawDesc, roleObjects))
                .setColor(ASSIGN_ROLE_PANEL_COLOR),
            guild,
            { imageTarget, footerEnabled: effectiveFooter },
        );

        const selectRow = new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder()
                .setCustomId('reaction_roles')
                .setPlaceholder('Select your roles')
                .setMinValues(0)
                .setMaxValues(1)
                .addOptions(
                    roleObjects.map(r => ({
                        label: r.name.substring(0, 100),
                        description: `Select or remove ${r.name}`.substring(0, 100),
                        value: r.id,
                    })),
                ),
        );

        await msg.edit({
            embeds: [updatedEmbed],
            components: [selectRow],
            files,
        });
    } catch (error) {
        logger.warn('Could not rebuild live reaction role panel:', error.message);
    }
}

async function showPanelDashboard(interaction, panelData, discordMsg, guildId, guild, client, panelStatus = null) {
    if (!panelStatus && client) {
        panelStatus = await getReactionRolePanelStatus(client, guild, panelData);
        if (panelStatus.recoveredId) {
            await migrateReactionRoleMessageId(client, guildId, panelData, panelStatus.recoveredId);
            discordMsg = panelStatus.message || discordMsg;
        }
    }

    const payload = buildReactionRoleDashboardPayload(panelData, discordMsg, guildId, guild, panelStatus);
    await InteractionHelper.safeEditReply(interaction, { ...payload, flags: DASHBOARD_EPHEMERAL });
}

function buildReactionRoleDashboardPayload(panelData, discordMsg, guildId, guild, panelStatus = null) {
    const channel = guild.channels.cache.get(panelData.channelId);
    const title = discordMsg?.embeds?.[0]?.title ?? 'Untitled Panel';
    const roleList =
        panelData.roles.length > 0
            ? panelData.roles.map(id => `<@&${id}>`).join(',')
            : '`None`';
    const footerActive = isFooterEnabled(panelData, discordMsg);
    const uploadedFile = getSafeBannerFileName(panelData);
    const activeBannerUrl = panelData.bannerUrl !== undefined
        ? panelData.bannerUrl
        : (discordMsg?.embeds?.[0]?.image?.url || '');
    const bannerSummary = uploadedFile
        ? `\`File: ${uploadedFile}\``
        : (activeBannerUrl ? '`URL Configured`' : '`None`');

    const embed = new EmbedBuilder()
        .setTitle('Reaction Roles Dashboard')
        .setDescription(
            `**Title:** ${title}\n\nSelect an option below to modify a setting.${discordMsg ? `\n[Click Here to View Panel](${discordMsg.url})` : ''}`,
        )
        .setColor(ASSIGN_ROLE_PANEL_COLOR)
        .addFields(
            { name: 'Panel Status', value: formatPanelStatusField(panelStatus), inline: false },
            { name: 'Channel', value: channel ? `<#${channel.id}>` : '`Not found`', inline: true },
            { name: 'Roles', value: `\`${panelData.roles.length} / 25\``, inline: true },
            { name: 'Footer + Timestamp', value: footerActive ? '`Enabled`' : '`Disabled`', inline: true },
            { name: 'Banner', value: bannerSummary, inline: true },
            { name: '\u200B', value: '\u200B', inline: true },
            { name: '\u200B', value: '\u200B', inline: true },
            { name: 'Role List', value: roleList, inline: false },
        )
        .setFooter({ text: 'Dashboard closes after 10 minutes of inactivity' })
        .setTimestamp();

    const buttons = [
        new ButtonBuilder()
            .setCustomId(`rr_repost_${guildId}`)
            .setLabel('Repost Panel')
            .setStyle(ButtonStyle.Primary)
            .setEmoji('📌'),
        new ButtonBuilder()
            .setCustomId(`rr_upload_banner_${guildId}`)
            .setLabel('Upload Banner')
            .setStyle(ButtonStyle.Primary)
            .setEmoji('🖼️'),
        new ButtonBuilder()
            .setCustomId(`rr_edit_text_${guildId}`)
            .setLabel('Edit Text / URL')
            .setStyle(ButtonStyle.Primary)
            .setEmoji('✏️'),
        new ButtonBuilder()
            .setCustomId(`rr_toggle_footer_${guildId}`)
            .setLabel(footerActive ? 'Disable Footer' : 'Enable Footer')
            .setStyle(footerActive ? ButtonStyle.Secondary : ButtonStyle.Success)
            .setEmoji('🏷️'),
        new ButtonBuilder()
            .setCustomId(`rr_delete_${guildId}`)
            .setLabel('Delete Panel')
            .setStyle(ButtonStyle.Danger)
            .setEmoji('🗑️'),
    ];

    const optionsSelect = new StringSelectMenuBuilder()
        .setCustomId(`rr_opts_${guildId}`)
        .setPlaceholder('Select an action...')
        .addOptions(
            new StringSelectMenuOptionBuilder()
                .setLabel('Add Role')
                .setDescription('Add a role to this panel (up to 25 total)')
                .setValue('add_role')
                .setEmoji('➕'),
            ...(panelData.roles.length > 0
                ? [
                      new StringSelectMenuOptionBuilder()
                          .setLabel('Remove Role')
                          .setDescription('Remove a role from this panel')
                          .setValue('remove_role')
                          .setEmoji('➖'),
                  ]
                : []),
        );

    return {
        embeds: [embed],
        components: [
            new ActionRowBuilder().addComponents(buttons),
            new ActionRowBuilder().addComponents(optionsSelect),
        ],
    };
}

async function migrateReactionRoleMessageId(client, guildId, panelData, newMessageId) {
    if (!newMessageId || panelData.messageId === newMessageId) return;
    const oldKey = getReactionRoleKey(guildId, panelData.messageId);
    panelData.messageId = newMessageId;
    await persistPanelData(client, guildId, panelData);
    await client.db.delete(oldKey).catch(() => {});
}

async function repostReactionRolePanel(guild, panelData, client, guildId, fallbackEmbed = null, existingMsg = null) {
    const channel = await guild.channels.fetch(panelData.channelId).catch(() => null);
    if (!channel) {
        throw createError(
            'Panel channel missing',
            ErrorTypes.CONFIGURATION,
            'The configured panel channel no longer exists.',
        );
    }

    const roleObjects = panelData.roles.map(id => guild.roles.cache.get(id)).filter(Boolean);
    if (roleObjects.length === 0) {
        throw createError(
            'No valid roles',
            ErrorTypes.VALIDATION,
            'This panel has no valid roles left to repost.',
        );
    }

    if (existingMsg) {
        await existingMsg.delete().catch(() => {});
    }

    const title = fallbackEmbed?.title || 'Reaction Roles';
    const rawDesc = (fallbackEmbed?.description || 'Select your roles using the menu below.')
        .split('\n\n**Available Roles**')[0];
    const { files, imageTarget } = await buildBannerFilesAndTarget(
        panelData,
        fallbackEmbed?.image?.url || '',
    );
    const footerEnabled = isFooterEnabled(panelData, existingMsg);

    const panelEmbed = applyPanelVisuals(
        new EmbedBuilder()
            .setTitle(title)
            .setDescription(buildRolePanelDescription(rawDesc, roleObjects))
            .setColor(ASSIGN_ROLE_PANEL_COLOR),
        guild,
        { imageTarget, footerEnabled },
    );

    const row = new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
            .setCustomId('reaction_roles')
            .setPlaceholder('Select your roles')
            .setMinValues(0)
            .setMaxValues(1)
            .addOptions(
                roleObjects.map(role => ({
                    label: role.name.substring(0, 100),
                    description: `Select or remove ${role.name}`.substring(0, 100),
                    value: role.id,
                })),
            ),
    );

    const sent = await channel.send({ embeds: [panelEmbed], components: [row], files });
    await migrateReactionRoleMessageId(client, guildId, panelData, sent.id);
    return sent;
}

async function handleUploadBanner(buttonInteraction, rootInteraction, panelData, guildId, guild, client) {
    await buttonInteraction.deferUpdate();

    const targetChannel = rootInteraction.channel;
    if (!targetChannel || !targetChannel.createMessageCollector) {
        await replyUserError(buttonInteraction, {
            type: ErrorTypes.UNKNOWN,
            message: 'Unable to listen for uploaded banner files in this channel.',
        });
        return;
    }

    await buttonInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('Upload Banner (Drag & Drop)')
                .setDescription(
                    'Kirim / **drag & drop** file gambar banner (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`) ke channel ini dalam waktu **60 detik**.\n\nKetik `clear` untuk menghapus banner.',
                )
                .setColor(ASSIGN_ROLE_PANEL_COLOR),
        ],
        flags: MessageFlags.Ephemeral,
    });

    const msgCollector = targetChannel.createMessageCollector({
        filter: m => m.author.id === buttonInteraction.user.id,
        time: 60_000,
        max: 1,
    });

    msgCollector.on('collect', async uploadedMsg => {
        const contentLower = (uploadedMsg.content || '').trim().toLowerCase();
        const attachment = uploadedMsg.attachments?.find(att => {
            const ext = path.extname(att.name || '').toLowerCase();
            return (att.contentType && att.contentType.startsWith('image/')) || ALLOWED_IMAGE_EXTS.has(ext);
        });

        await uploadedMsg.delete().catch(() => {});

        const channel = guild.channels.cache.get(panelData.channelId);
        const discordMsg = channel
            ? await channel.messages.fetch(panelData.messageId).catch(() => null)
            : null;

        if (contentLower === 'clear') {
            await deleteBannerFileIfExists(panelData.bannerFile);
            panelData.bannerFile = '';
            panelData.bannerUrl = '';
            await persistPanelData(client, guildId, panelData);

            if (discordMsg?.embeds?.[0]) {
                const updatedEmbed = applyPanelVisuals(
                    EmbedBuilder.from(discordMsg.embeds[0]),
                    guild,
                    { imageTarget: null, footerEnabled: isFooterEnabled(panelData, discordMsg) },
                );
                await discordMsg.edit({ embeds: [updatedEmbed], files: [] }).catch(() => {});
            }

            await buttonInteraction.followUp({
                embeds: [successEmbed('Banner Removed', 'Banner panel telah dihapus.')],
                flags: MessageFlags.Ephemeral,
            });

            const refreshedMsg = channel
                ? await channel.messages.fetch(panelData.messageId).catch(() => null)
                : null;
            await showPanelDashboard(rootInteraction, panelData, refreshedMsg, guildId, guild, client);
            return;
        }

        if (!attachment) {
            await replyUserError(buttonInteraction, {
                type: ErrorTypes.VALIDATION,
                message: 'Tidak ada file gambar valid yang terdeteksi. Drag & drop file gambar (.png, .jpg, .webp, .gif) atau ketik `clear`.',
            });
            return;
        }

        try {
            const oldFile = panelData.bannerFile;
            const savedFileName = await saveBannerAttachmentToDisk(guildId, panelData.messageId, attachment);
            panelData.bannerFile = savedFileName;
            panelData.bannerUrl = '';
            await persistPanelData(client, guildId, panelData);
            if (oldFile && oldFile !== savedFileName) {
                await deleteBannerFileIfExists(oldFile);
            }

            if (discordMsg?.embeds?.[0]) {
                const { files, imageTarget } = await buildBannerFilesAndTarget(panelData);
                const updatedEmbed = applyPanelVisuals(
                    EmbedBuilder.from(discordMsg.embeds[0]),
                    guild,
                    { imageTarget, footerEnabled: isFooterEnabled(panelData, discordMsg) },
                );
                await discordMsg.edit({ embeds: [updatedEmbed], files }).catch(() => {});
            }

            await buttonInteraction.followUp({
                embeds: [successEmbed('Banner Uploaded', `Banner **${attachment.name}** berhasil dipasang ke panel.`)],
                flags: MessageFlags.Ephemeral,
            });

            const refreshedMsg = channel
                ? await channel.messages.fetch(panelData.messageId).catch(() => null)
                : null;
            await showPanelDashboard(rootInteraction, panelData, refreshedMsg, guildId, guild, client);
        } catch (err) {
            logger.error('Failed to process uploaded banner:', err);
            await replyUserError(buttonInteraction, {
                type: ErrorTypes.UNKNOWN,
                message: 'Gagal memproses file banner yang diunggah.',
            });
        }
    });

    msgCollector.on('end', (collected, reason) => {
        if (reason === 'time' && collected.size === 0) {
            replyUserError(buttonInteraction, {
                type: ErrorTypes.RATE_LIMIT,
                message: 'Waktu upload banner habis (60 detik). Tidak ada perubahan.',
            }).catch(() => {});
        }
    });
}

async function handleToggleFooter(buttonInteraction, rootInteraction, panelData, guildId, guild, client) {
    await buttonInteraction.deferUpdate();

    const channel = guild.channels.cache.get(panelData.channelId);
    const discordMsg = channel
        ? await channel.messages.fetch(panelData.messageId).catch(() => null)
        : null;

    const currentFooter = isFooterEnabled(panelData, discordMsg);
    const nextFooter = !currentFooter;
    panelData.footerEnabled = nextFooter;
    await persistPanelData(client, guildId, panelData);

    if (discordMsg?.embeds?.[0]) {
        const currentEmbed = discordMsg.embeds[0];
        const { files, imageTarget } = await buildBannerFilesAndTarget(
            panelData,
            currentEmbed.image?.url || '',
        );
        const updatedEmbed = applyPanelVisuals(
            EmbedBuilder.from(currentEmbed),
            guild,
            { imageTarget, footerEnabled: nextFooter },
        );
        await discordMsg.edit({ embeds: [updatedEmbed], files }).catch(() => {});
    }

    await buttonInteraction.followUp({
        embeds: [
            successEmbed(
                'Footer Updated',
                nextFooter ? 'Panel footer & timestamp telah **diaktifkan**.' : 'Panel footer & timestamp telah **dinonaktifkan**.',
            ),
        ],
        flags: MessageFlags.Ephemeral,
    });

    const refreshedMsg = channel
        ? await channel.messages.fetch(panelData.messageId).catch(() => null)
        : null;
    await showPanelDashboard(rootInteraction, panelData, refreshedMsg, guildId, guild, client);
}

async function handleDashboard(interaction, selectedPanelId) {
    const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: DASHBOARD_EPHEMERAL });
    if (!deferSuccess) return;

    const client = interaction.client;
    const guildId = interaction.guild.id;
    const guild = interaction.guild;

    const panels = await getAllReactionRoleMessages(client, guildId);
    if (!panels?.length) {
        throw createError(
            'No panels',
            ErrorTypes.CONFIGURATION,
            'No reaction role panels found. Use `/reactroles setup` first.',
        );
    }

    let panelData = selectedPanelId ? panels.find(p => p.messageId === selectedPanelId) : null;
    if (!panelData) {
        if (panels.length === 1) {
            panelData = panels[0];
        } else {
            throw createError(
                'Panel required',
                ErrorTypes.VALIDATION,
                'Multiple panels exist. Choose one using the **panel** option.',
            );
        }
    }

    let panelStatus = await getReactionRolePanelStatus(client, guild, panelData);
    if (panelStatus.recoveredId) {
        await migrateReactionRoleMessageId(client, guildId, panelData, panelStatus.recoveredId);
        panelStatus = await getReactionRolePanelStatus(client, guild, panelData);
    }

    const discordMsg = panelStatus.message || (await fetchPanelDiscordMessage(guild, panelData));
    const payload = buildReactionRoleDashboardPayload(panelData, discordMsg, guildId, guild, panelStatus);

    await startDashboardSession({
        interaction,
        ...payload,
        flags: DASHBOARD_EPHEMERAL,
        selectMenuId: `rr_opts_${guildId}`,
        buttonMatcher: (customId) =>
            customId === `rr_edit_text_${guildId}` ||
            customId === `rr_upload_banner_${guildId}` ||
            customId === `rr_toggle_footer_${guildId}` ||
            customId === `rr_delete_${guildId}` ||
            customId === `rr_repost_${guildId}`,
        onSelect: async (selectInteraction) => {
            const selectedOption = selectInteraction.values[0];
            if (selectedOption === 'add_role') {
                await handleAddRole(selectInteraction, interaction, panelData, guildId, guild, client);
            } else if (selectedOption === 'remove_role') {
                await handleRemoveRole(selectInteraction, interaction, panelData, panels, guildId, guild, client);
            }
        },
        onButton: async (btnInteraction) => {
            if (btnInteraction.customId === `rr_repost_${guildId}`) {
                await btnInteraction.deferUpdate();
                const latestMsg = await fetchPanelDiscordMessage(guild, panelData) || discordMsg;
                const fallbackEmbed = latestMsg?.embeds?.[0];
                const newMsg = await repostReactionRolePanel(
                    guild,
                    panelData,
                    client,
                    guildId,
                    fallbackEmbed,
                    latestMsg,
                );
                await btnInteraction.followUp({
                    embeds: [successEmbed('Panel Reposted', `Reaction role panel reposted in ${newMsg.channel}.`)],
                    flags: MessageFlags.Ephemeral,
                });
                await showPanelDashboard(
                    interaction,
                    panelData,
                    newMsg,
                    guildId,
                    guild,
                    client,
                    { exists: true, message: newMsg },
                );
                return;
            }

            if (btnInteraction.customId === `rr_upload_banner_${guildId}`) {
                await handleUploadBanner(btnInteraction, interaction, panelData, guildId, guild, client);
                return;
            }

            if (btnInteraction.customId === `rr_toggle_footer_${guildId}`) {
                await handleToggleFooter(btnInteraction, interaction, panelData, guildId, guild, client);
                return;
            }

            if (btnInteraction.customId === `rr_edit_text_${guildId}`) {
                await handleEditText(btnInteraction, interaction, panelData, guildId, guild, client);
                return;
            }

            if (btnInteraction.customId === `rr_delete_${guildId}`) {
                await handleDeletePanel(btnInteraction, interaction, panelData, panels, guildId, guild, client);
            }
        },
    });
}

async function handleEditText(buttonInteraction, rootInteraction, panelData, guildId, guild, client) {
    const channel = guild.channels.cache.get(panelData.channelId);
    const discordMsg = channel
        ? await channel.messages.fetch(panelData.messageId).catch(() => null)
        : null;

    const rawCurrentTitle = discordMsg?.embeds?.[0]?.title ?? '';
    const rawCurrentDesc = (discordMsg?.embeds?.[0]?.description ?? '').split('\n\n**Available Roles**')[0];
    const rawCurrentBanner = panelData.bannerUrl !== undefined
        ? panelData.bannerUrl
        : (discordMsg?.embeds?.[0]?.image?.url ?? '');

    const modal = new ModalBuilder()
        .setCustomId('rr_edit_text')
        .setTitle('Edit Panel & Banner URL')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('panel_title')
                    .setLabel('Title')
                    .setStyle(TextInputStyle.Short)
                    .setValue(rawCurrentTitle)
                    .setMaxLength(256)
                    .setMinLength(1)
                    .setRequired(true),
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('panel_description')
                    .setLabel('Description')
                    .setStyle(TextInputStyle.Paragraph)
                    .setValue(rawCurrentDesc)
                    .setMaxLength(2048)
                    .setMinLength(1)
                    .setRequired(true),
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('panel_banner_url')
                    .setLabel('Banner Image URL (opsional)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(rawCurrentBanner)
                    .setMaxLength(500)
                    .setRequired(false),
            ),
        );

    try {
        await buttonInteraction.showModal(modal);
    } catch (error) {
        logger.error('Error showing edit text modal:', error);
        await replyUserError(buttonInteraction, {
            type: ErrorTypes.UNKNOWN,
            message: 'Failed to show the edit panel text modal. Please try again.',
        }).catch(() => {});
        return;
    }

    const submitted = await buttonInteraction
        .awaitModalSubmit({
            filter: i => i.customId === 'rr_edit_text' && i.user.id === buttonInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const newTitle = submitted.fields.getTextInputValue('panel_title').trim();
    const newDescription = submitted.fields.getTextInputValue('panel_description').trim();
    const newBannerInput = submitted.fields.getTextInputValue('panel_banner_url')?.trim() || '';

    if (newBannerInput && !isValidHttpUrl(newBannerInput)) {
        await replyUserError(submitted, {
            type: ErrorTypes.VALIDATION,
            message: 'Banner URL must be a valid http or https link.',
        });
        return;
    }

    if (newBannerInput) {
        await deleteBannerFileIfExists(panelData.bannerFile);
        panelData.bannerFile = '';
        panelData.bannerUrl = newBannerInput;
    } else if (panelData.bannerUrl) {
        panelData.bannerUrl = '';
    }
    await persistPanelData(client, guildId, panelData);

    if (discordMsg) {
        const roleObjects = panelData.roles
            .map(id => guild.roles.cache.get(id))
            .filter(Boolean);
        const { files, imageTarget } = await buildBannerFilesAndTarget(
            panelData,
            newBannerInput || (!panelData.bannerFile ? (discordMsg.embeds[0]?.image?.url || '') : ''),
        );
        const updatedEmbed = applyPanelVisuals(
            EmbedBuilder.from(discordMsg.embeds[0])
                .setTitle(newTitle)
                .setDescription(
                    roleObjects.length > 0
                        ? buildRolePanelDescription(newDescription, roleObjects)
                        : newDescription,
                )
                .setColor(ASSIGN_ROLE_PANEL_COLOR),
            guild,
            { imageTarget, footerEnabled: isFooterEnabled(panelData, discordMsg) },
        );

        await discordMsg.edit({ embeds: [updatedEmbed], files }).catch(() => {});
    }

    await submitted.reply({
        embeds: [successEmbed('Panel Updated', 'The title, description, and banner setting have been updated.')],
        flags: MessageFlags.Ephemeral,
    });

    const refreshedMsg = channel
        ? await channel.messages.fetch(panelData.messageId).catch(() => null)
        : null;
    await showPanelDashboard(rootInteraction, panelData, refreshedMsg, guildId, guild, client);
}

async function handleAddRole(selectInteraction, rootInteraction, panelData, guildId, guild, client) {
    await selectInteraction.deferUpdate();

    if (panelData.roles.length >= 25) {
        await replyUserError(selectInteraction, {
            type: ErrorTypes.VALIDATION,
            message: 'This panel already has the maximum of 25 roles.',
        });
        return;
    }

    const roleSelect = new RoleSelectMenuBuilder()
        .setCustomId('rr_add_role_pick')
        .setPlaceholder('Select a role to add...')
        .setMaxValues(1);

    await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('Add Role')
                .setDescription(
                    `**Current roles:** ${panelData.roles.length}/25\n\nSelect a role to add to this panel.`,
                )
                .setColor(ASSIGN_ROLE_PANEL_COLOR),
        ],
        components: [new ActionRowBuilder().addComponents(roleSelect)],
        flags: MessageFlags.Ephemeral,
    });

    const roleCollector = rootInteraction.channel.createMessageComponentCollector({
        componentType: ComponentType.RoleSelect,
        filter: i =>
            i.user.id === selectInteraction.user.id && i.customId === 'rr_add_role_pick',
        time: 60_000,
        max: 1,
    });

    roleCollector.on('collect', async roleInteraction => {
        await roleInteraction.deferUpdate();
        const role = roleInteraction.roles.first();

        if (panelData.roles.includes(role.id)) {
            await replyUserError(roleInteraction, {
                type: ErrorTypes.VALIDATION,
                message: `${role} is already in this panel.`,
            });
            return;
        }
        if (role.id === guild.id) {
            await replyUserError(roleInteraction, {
                type: ErrorTypes.VALIDATION,
                message: 'You cannot use @everyone.',
            });
            return;
        }
        if (role.managed) {
            await replyUserError(roleInteraction, {
                type: ErrorTypes.VALIDATION,
                message: 'Managed/bot roles cannot be used.',
            });
            return;
        }
        if (hasDangerousPermissions(role)) {
            await replyUserError(roleInteraction, {
                type: ErrorTypes.PERMISSION,
                message: 'That role has sensitive permissions (Administrator, Manage Server, etc.) and cannot be used.',
            });
            return;
        }
        if (role.position >= guild.members.me.roles.highest.position) {
            await replyUserError(roleInteraction, {
                type: ErrorTypes.PERMISSION,
                message: "That role is above my highest role in the hierarchy. Move my role above it first.",
            });
            return;
        }

        panelData.roles.push(role.id);
        await persistPanelData(client, guildId, panelData);

        await rebuildLivePanelMessage(guild, panelData);

        await roleInteraction.followUp({
            embeds: [successEmbed('Role Added', `${role} has been added to the panel.`)],
            flags: MessageFlags.Ephemeral,
        });

        const channel = guild.channels.cache.get(panelData.channelId);
        const discordMsg = channel
            ? await channel.messages.fetch(panelData.messageId).catch(() => null)
            : null;
        await showPanelDashboard(rootInteraction, panelData, discordMsg, guildId, guild, client);
    });

    roleCollector.on('end', (collected, reason) => {
        if (reason === 'time' && collected.size === 0) {
            replyUserError(selectInteraction, {
                type: ErrorTypes.RATE_LIMIT,
                message: 'No role selected. Nothing was changed.',
            }).catch(() => {});
        }
    });
}

async function handleRemoveRole(selectInteraction, rootInteraction, panelData, panels, guildId, guild, client) {
    await selectInteraction.deferUpdate();

    const roleOptions = panelData.roles
        .map(id => {
            const role = guild.roles.cache.get(id);
            return role ? { label: role.name.substring(0, 100), value: id } : null;
        })
        .filter(Boolean);

    if (roleOptions.length === 0) {
        await replyUserError(selectInteraction, {
            type: ErrorTypes.USER_INPUT,
            message: 'The roles on this panel no longer exist in the server.',
        });
        return;
    }

    const removeSelect = new StringSelectMenuBuilder()
        .setCustomId('rr_remove_role_pick')
        .setPlaceholder('Select a role to remove...')
        .setMaxValues(1)
        .addOptions(
            roleOptions.map(r =>
                new StringSelectMenuOptionBuilder().setLabel(r.label).setValue(r.value),
            ),
        );

    await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('Remove Role')
                .setDescription('Select the role you want to remove from this panel.')
                .setColor(ASSIGN_ROLE_PANEL_COLOR),
        ],
        components: [new ActionRowBuilder().addComponents(removeSelect)],
        flags: MessageFlags.Ephemeral,
    });

    const removeCollector = rootInteraction.channel.createMessageComponentCollector({
        componentType: ComponentType.StringSelect,
        filter: i =>
            i.user.id === selectInteraction.user.id && i.customId === 'rr_remove_role_pick',
        time: 60_000,
        max: 1,
    });

    removeCollector.on('collect', async removeInteraction => {
        await removeInteraction.deferUpdate();
        const roleId = removeInteraction.values[0];
        const role = guild.roles.cache.get(roleId);

        panelData.roles = panelData.roles.filter(id => id !== roleId);

        if (panelData.roles.length === 0) {
            await deleteBannerFileIfExists(panelData.bannerFile);
            const channel = guild.channels.cache.get(panelData.channelId);
            if (channel) {
                const msg = await channel.messages.fetch(panelData.messageId).catch(() => null);
                if (msg) await msg.delete().catch(() => {});
            }
            await deleteReactionRoleMessage(client, guildId, panelData.messageId);

            await removeInteraction.followUp({
                embeds: [
                    successEmbed(
                        '✅ Role Removed',
                        'That was the last role on the panel. The panel has been deleted.',
                    ),
                ],
                flags: MessageFlags.Ephemeral,
            });

            const panelIndex = panels.findIndex(p => p.messageId === panelData.messageId);
            if (panelIndex > -1) {
                panels.splice(panelIndex, 1);
            }

            if (panels.length === 0) {
                await InteractionHelper.safeEditReply(rootInteraction, {
                    embeds: [
                        new EmbedBuilder()
                            .setTitle('Reaction Roles Dashboard')
                            .setDescription('No panels remain. Use `/reactroles setup` to create one.')
                            .setColor(ASSIGN_ROLE_PANEL_COLOR),
                    ],
                    components: [],
                    flags: DASHBOARD_EPHEMERAL,
                });
            } else {
                await InteractionHelper.safeEditReply(rootInteraction, {
                    embeds: [
                        new EmbedBuilder()
                            .setTitle('Reaction Roles Dashboard')
                            .setDescription('Panel deleted. Run `/reactroles dashboard` to manage another panel.')
                            .setColor(getColor('success')),
                    ],
                    components: [],
                    flags: DASHBOARD_EPHEMERAL,
                });
            }
        } else {
            await persistPanelData(client, guildId, panelData);
            await rebuildLivePanelMessage(guild, panelData);

            await removeInteraction.followUp({
                embeds: [
                    successEmbed(
                        '✅ Role Removed',
                        `${role ? role.toString() : `<@&${roleId}>`} has been removed from the panel.`,
                    ),
                ],
                flags: MessageFlags.Ephemeral,
            });

            const channel = guild.channels.cache.get(panelData.channelId);
            const discordMsg = channel
                ? await channel.messages.fetch(panelData.messageId).catch(() => null)
                : null;
            await showPanelDashboard(rootInteraction, panelData, discordMsg, guildId, guild, client);
        }
    });

    removeCollector.on('end', (collected, reason) => {
        if (reason === 'time' && collected.size === 0) {
            replyUserError(selectInteraction, {
                type: ErrorTypes.RATE_LIMIT,
                message: 'No role selected. Nothing was changed.',
            }).catch(() => {});
        }
    });
}

async function handleDeletePanel(btnInteraction, rootInteraction, panelData, panels, guildId, guild, client) {
    const channel = guild.channels.cache.get(panelData.channelId);
    const discordMsg = channel
        ? await channel.messages.fetch(panelData.messageId).catch(() => null)
        : null;
    const title = discordMsg?.embeds?.[0]?.title ?? 'this panel';

    const deleteModal = new ModalBuilder()
        .setCustomId('rr_delete_confirm_modal')
        .setTitle('Delete Reaction Role Panel');

    const deleteWarningText = new TextDisplayBuilder()
        .setContent(`⚠️ You are about to permanently delete the panel **${title}**. This will remove the Discord message and all associated reaction role assignments.`);

    const deleteCheckbox = new CheckboxBuilder()
        .setCustomId('delete_confirmation')
        .setDefault(false);

    const deleteCheckboxLabel = new LabelBuilder()
        .setLabel('I confirm — this cannot be undone')
        .setCheckboxComponent(deleteCheckbox);

    deleteModal
        .addTextDisplayComponents(deleteWarningText)
        .addLabelComponents(deleteCheckboxLabel);

    await btnInteraction.showModal(deleteModal);

    const submitted = await btnInteraction
        .awaitModalSubmit({
            filter: i => i.customId === 'rr_delete_confirm_modal' && i.user.id === btnInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) {
        await showPanelDashboard(rootInteraction, panelData, discordMsg, guildId, guild, client);
        return;
    }

    const confirmed = submitted.fields.getCheckbox('delete_confirmation');

    if (!confirmed) {
        await replyUserError(submitted, { type: ErrorTypes.VALIDATION, message: 'You must tick the confirmation checkbox to delete the panel.' });
        await showPanelDashboard(rootInteraction, panelData, discordMsg, guildId, guild, client);
        return;
    }

    await submitted.deferUpdate();

    await deleteBannerFileIfExists(panelData.bannerFile);
    if (discordMsg) {
        await discordMsg.delete().catch(() => {});
    }
    await deleteReactionRoleMessage(client, guildId, panelData.messageId);

    try {
        await logEvent({
            client,
            guildId,
            eventType: EVENT_TYPES.REACTION_ROLE_DELETE,
            data: {
                description: `Reaction role panel deleted by ${submitted.user.tag}`,
                userId: submitted.user.id,
                channelId: panelData.channelId,
                fields: [
                    { name: 'Panel', value: title, inline: true },
                    { name: 'Channel', value: channel ? channel.toString() : 'Unknown', inline: true },
                ],
            },
        });
    } catch (logErr) {
        logger.warn('Failed to log reaction role deletion:', logErr);
    }

    await submitted.followUp({
        embeds: [successEmbed('Panel Deleted', `**${title}** has been deleted.`)],
        flags: MessageFlags.Ephemeral,
    });

    const panelIndex = panels.findIndex(p => p.messageId === panelData.messageId);
    if (panelIndex > -1) {
        panels.splice(panelIndex, 1);
    }

    if (panels.length === 0) {
        await InteractionHelper.safeEditReply(rootInteraction, {
            embeds: [
                new EmbedBuilder()
                    .setTitle('Reaction Roles Dashboard')
                    .setDescription('No panels remain. Use `/reactroles setup` to create one.')
                    .setColor(ASSIGN_ROLE_PANEL_COLOR),
            ],
            components: [],
            flags: DASHBOARD_EPHEMERAL,
        });
    } else {
        await InteractionHelper.safeEditReply(rootInteraction, {
            embeds: [
                new EmbedBuilder()
                    .setTitle('Reaction Roles Dashboard')
                    .setDescription('Panel deleted. Run `/reactroles dashboard` to manage another panel.')
                    .setColor(getColor('success')),
            ],
            components: [],
            flags: DASHBOARD_EPHEMERAL,
        });
    }
}

async function handleResetCooldown(interaction) {
    const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
    if (!deferSuccess) return;

    const targetUser = interaction.options.getUser('member', true);
    const guildId = interaction.guildId;
    const client = interaction.client;
    const cooldownKey = `rr_cooldown:${guildId}:${targetUser.id}`;

    const existing = await client.db.get(cooldownKey).catch(() => null);
    if (!existing) {
        await InteractionHelper.safeEditReply(interaction, {
            embeds: [
                infoEmbed(
                    'No Active Cooldown',
                    `${targetUser} tidak memiliki cooldown reaction role yang aktif saat ini.`
                )
            ]
        });
        return;
    }

    await client.db.delete(cooldownKey);
    logger.info(`Reaction role cooldown reset for ${targetUser.tag} (${targetUser.id}) by ${interaction.user.tag}`);

    await InteractionHelper.safeEditReply(interaction, {
        embeds: [
            successEmbed(
                'Cooldown Reset',
                `✅ Cooldown reaction role untuk ${targetUser} telah di-reset. Member tersebut sekarang bisa langsung mengganti role.`
            )
        ]
    });
}
