limport crypto from 'node:crypto';
import {
    SlashCommandBuilder,
    PermissionFlagsBits,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    MessageFlags,
    ChannelType,
} from 'discord.js';
import { successEmbed, errorEmbed, infoEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { startDashboardSession } from '../../utils/dashboardSession.js';
import { logEvent, EVENT_TYPES } from '../../services/loggingService.js';
import { getColor } from '../../config/bot.js';

const MOD_PANEL_COLOR = '#e67e22';

function createCaseId(prefix = 'CASE') {
    return `${prefix}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

function getNotesKey(guildId, userId) {
    return `mod_notes:${guildId}:${userId}`;
}

function getWarningsKey(guildId, userId) {
    return `mod_warnings:${guildId}:${userId}`;
}

function getCasesKey(guildId) {
    return `mod_cases:${guildId}`;
}

function isSupportedLockChannel(channel) {
    return (
        Boolean(channel) &&
        (channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement)
    );
}

function isChannelLockedForEveryone(guild, channel) {
    const everyoneRole = guild?.roles?.everyone;
    if (!isSupportedLockChannel(channel) || !everyoneRole) return false;
    const perms = channel.permissionsFor(everyoneRole);
    return perms?.has(PermissionFlagsBits.SendMessages) === false;
}

async function safeModalDeferReply(submitted) {
    if (!submitted || submitted.deferred || submitted.replied) return false;
    try {
        await submitted.deferReply({ flags: MessageFlags.Ephemeral });
        return true;
    } catch (err) {
        if (err?.code === 10062) {
            logger.warn(`ModDash modal interaction expired before deferReply (${submitted.customId})`);
            return false;
        }
        throw err;
    }
}

async function readArrayDb(client, key) {
    if (!client?.db?.get) return [];
    const raw = await client.db.get(key).catch(() => null);
    if (Array.isArray(raw)) return raw;
    if (typeof raw === 'string' && raw.trim()) {
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) return parsed;
        } catch {
            return [];
        }
    }
    return [];
}

async function writeArrayDb(client, key, list) {
    if (!client?.db?.set) return;
    await client.db.set(key, list).catch((err) => {
        logger.warn(`Failed to write DB key ${key}:`, err);
    });
}

async function recordModCase(client, guildId, entry) {
    const key = getCasesKey(guildId);
    const cases = await readArrayDb(client, key);
    cases.push({
        caseId: entry.caseId || createCaseId('MOD'),
        type: entry.type,
        targetId: entry.targetId || '-',
        targetTag: entry.targetTag || '-',
        moderatorId: entry.moderatorId,
        moderatorTag: entry.moderatorTag,
        reason: entry.reason || 'No reason provided',
        createdAt: Date.now(),
    });
    if (cases.length > 200) {
        cases.splice(0, cases.length - 200);
    }
    await writeArrayDb(client, key, cases);
}

function parseUserIdsList(raw) {
    return String(raw || '')
        .split(/[\s,;\n]+/)
        .map(s => s.trim())
        .filter(id => /^\d{15,22}$/.test(id));
}

function buildModDashboardPayload(guild, channel, statusNote = null) {
    const locked = isChannelLockedForEveryone(guild, channel);
    const lockStatusLabel = locked ? '🟢 Lock: Enable (Terkunci)' : '⚪ Lock: Disable (Terbuka)';

    const embed = new EmbedBuilder()
        .setTitle('🛡️ Moderation Dashboard')
        .setDescription(
            `Panel kontrol moderasi full-button untuk **${guild.name}**.\n` +
            `**Status Channel Ini:** ${lockStatusLabel}` +
            (statusNote ? `\n**Aktivitas Terakhir:** ${statusNote}` : '')
        )
        .setColor(MOD_PANEL_COLOR)
        .addFields(
            { name: 'Baris 1 • Utama', value: '`Ban` • `Kick` • `DM` • `Purge`', inline: false },
            { name: 'Baris 2 • Channel & Mute', value: '`Say` • `Lock Toggle` • `Untimeout`', inline: false },
            { name: 'Baris 3 • Warn & Notes', value: '`Warn` • `Warnings` • `Note +` • `Note View`', inline: false },
            { name: 'Baris 4 • Mass & Riwayat', value: '`Unban` • `Masskick` • `Massban` • `Cases`', inline: false },
        )
        .setFooter({ text: 'Dashboard aktif selama 10 menit' })
        .setTimestamp();

    const row1 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`mod_btn_ban_${guild.id}`).setLabel('Ban').setEmoji('🔨').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`mod_btn_kick_${guild.id}`).setLabel('Kick').setEmoji('👢').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`mod_btn_dm_${guild.id}`).setLabel('DM').setEmoji('✉️').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`mod_btn_purge_${guild.id}`).setLabel('Purge').setEmoji('🧹').setStyle(ButtonStyle.Secondary),
    );

    const row2 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`mod_btn_say_${guild.id}`).setLabel('Say').setEmoji('📢').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId(`mod_btn_lock_toggle_${guild.id}`)
            .setLabel(locked ? 'Lock: Enable' : 'Lock: Disable')
            .setEmoji(locked ? '🔒' : '🔓')
            .setStyle(locked ? ButtonStyle.Success : ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`mod_btn_untimeout_${guild.id}`).setLabel('Untimeout').setEmoji('⏱️').setStyle(ButtonStyle.Secondary),
    );

    const row3 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`mod_btn_warn_${guild.id}`).setLabel('Warn').setEmoji('⚠️').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`mod_btn_warnings_${guild.id}`).setLabel('Warnings').setEmoji('📋').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`mod_btn_note_add_${guild.id}`).setLabel('Note +').setEmoji('📝').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`mod_btn_note_view_${guild.id}`).setLabel('Note View').setEmoji('🗂️').setStyle(ButtonStyle.Secondary),
    );

    const row4 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`mod_btn_unban_${guild.id}`).setLabel('Unban').setEmoji('♻️').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId
