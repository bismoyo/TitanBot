import crypto from 'node:crypto';
import {
    SlashCommandBuilder,
    PermissionFlagsBits,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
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

function buildModDashboardPayload(guild, statusNote = null) {
    const embed = new EmbedBuilder()
        .setTitle('🛡️ Moderation Dashboard')
        .setDescription(
            `Panel kontrol moderasi terpadu untuk **${guild.name}**.\n` +
            'Gunakan tombol cepat di baris atas atau pilih aksi lengkap dari menu *dropdown* di bawah.' +
            (statusNote ? `\n\n**Aktivitas Terakhir:** ${statusNote}` : '')
        )
        .setColor(MOD_PANEL_COLOR)
        .addFields(
            { name: 'Member & DM', value: '`Ban` • `Kick` • `Unban` • `Untimeout` • `DM`', inline: false },
            { name: 'Pesan & Channel', value: '`Purge` • `Say` • `Lock` • `Unlock` • `Masskick` • `Massban`', inline: false },
            { name: 'Catatan & Riwayat', value: '`Warn` • `Warnings` • `Usernotes` • `Cases`', inline: false },
        )
        .setFooter({ text: 'Dashboard aktif selama 10 menit' })
        .setTimestamp();

    const row1 = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`mod_btn_ban_${guild.id}`)
            .setLabel('Ban')
            .setEmoji('🔨')
            .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
            .setCustomId(`mod_btn_kick_${guild.id}`)
            .setLabel('Kick')
            .setEmoji('👢')
            .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
            .setCustomId(`mod_btn_dm_${guild.id}`)
            .setLabel('DM')
            .setEmoji('✉️')
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId(`mod_btn_purge_${guild.id}`)
            .setLabel('Purge')
            .setEmoji('🧹')
            .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId(`mod_btn_say_${guild.id}`)
            .setLabel('Say')
            .setEmoji('📢')
            .setStyle(ButtonStyle.Secondary),
    );

    const actionMenu = new StringSelectMenuBuilder()
        .setCustomId(`mod_menu_action_${guild.id}`)
        .setPlaceholder('Pilih aksi moderasi lainnya...')
        .addOptions(
            new StringSelectMenuOptionBuilder().setLabel('Unban User').setDescription('Cabut ban berdasarkan User ID').setValue('unban').setEmoji('🔓'),
            new StringSelectMenuOptionBuilder().setLabel('Untimeout Member').setDescription('Cabut timeout/mute member').setValue('untimeout').setEmoji('⏱️'),
            new StringSelectMenuOptionBuilder().setLabel('Warn Member').setDescription('Beri peringatan & simpan ke riwayat warn').setValue('warn').setEmoji('⚠️'),
            new StringSelectMenuOptionBuilder().setLabel('View Warnings').setDescription('Lihat daftar warn milik User ID').setValue('warnings').setEmoji('📋'),
            new StringSelectMenuOptionBuilder().setLabel('Add Usernote').setDescription('Tambah catatan internal staff untuk user').setValue('usernotes_add').setEmoji('📝'),
            new StringSelectMenuOptionBuilder().setLabel('View Usernotes').setDescription('Lihat catatan internal staff untuk user').setValue('usernotes_view').setEmoji('🗂️'),
            new StringSelectMenuOptionBuilder().setLabel('Lock Channel').setDescription('Kunci kirim pesan member di channel ini').setValue('lock').setEmoji('🔒'),
            new StringSelectMenuOptionBuilder().setLabel('Unlock Channel').setDescription('Buka kembali kunci channel ini').setValue('unlock').setEmoji('🔓'),
            new StringSelectMenuOptionBuilder().setLabel('Masskick').setDescription('Kick beberapa User ID sekaligus').setValue('masskick').setEmoji('🚨'),
            new StringSelectMenuOptionBuilder().setLabel('Massban').setDescription('Ban beberapa User ID sekaligus').setValue('massban').setEmoji('⛔'),
            new StringSelectMenuOptionBuilder().setLabel('View Cases').setDescription('Lihat riwayat case moderasi terbaru').setValue('cases').setEmoji('📁'),
        );

    const row2 = new ActionRowBuilder().addComponents(actionMenu);

    return {
        embeds: [embed],
        components: [row1, row2],
    };
}

async function refreshDashboard(rootInteraction, guild, statusNote) {
    const payload = buildModDashboardPayload(guild, statusNote);
    await InteractionHelper.safeEditReply(rootInteraction, {
        ...payload,
        flags: MessageFlags.Ephemeral,
    });
}

function parseUserIdsList(raw) {
    return String(raw || '')
        .split(/[\s,;\n]+/)
        .map(s => s.trim())
        .filter(id => /^\d{15,22}$/.test(id));
}

async function handleBanModal(btnInteraction, rootInteraction, guild, client) {
    const modal = new ModalBuilder()
        .setCustomId('mod_modal_ban')
        .setTitle('Ban Member')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('target_id').setLabel('Target User ID').setStyle(TextInputStyle.Short).setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('reason').setLabel('Alasan Ban').setStyle(TextInputStyle.Paragraph).setMaxLength(500).setRequired(false)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('delete_days').setLabel('Hapus Pesan (0 - 7 hari)').setStyle(TextInputStyle.Short).setValue('0').setMaxLength(1).setRequired(false)
            )
        );

    await btnInteraction.showModal(modal);
    const submitted = await btnInteraction.awaitModalSubmit({
        filter: i => i.customId === 'mod_modal_ban' && i.user.id === btnInteraction.user.id,
        time: 120_000,
    }).catch(() => null);
    if (!submitted) return;

    await submitted.deferReply({ flags: MessageFlags.Ephemeral });

    const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
    if (!me?.permissions.has(PermissionFlagsBits.BanMembers)) {
        return submitted.editReply({ embeds: [errorEmbed('Izin Kurang', 'Bot tidak memiliki izin **Ban Members**.')] });
    }

    const targetId = submitted.fields.getTextInputValue('target_id').trim();
    const reason = (submitted.fields.getTextInputValue('reason') || 'No reason provided').trim();
    const rawDays = parseInt(submitted.fields.getTextInputValue('delete_days') || '0', 10);
    const deleteDays = Number.isFinite(rawDays) ? Math.min(7, Math.max(0, rawDays)) : 0;

    if (!/^\d{15,22}$/.test(targetId)) {
        return submitted.editReply({ embeds: [errorEmbed('ID Tidak Valid', 'Masukkan User ID Discord yang valid.')] });
    }
    if (targetId === submitted.user.id || targetId === client.user.id || targetId === guild.ownerId) {
        return submitted.editReply({ embeds: [errorEmbed('Target Ditolak', 'Target tidak dapat di-ban.')] });
    }

    const targetMember = await guild.members.fetch(targetId).catch(() => null);
    if (targetMember && (!targetMember.bannable || targetMember.roles.highest.position >= me.roles.highest.position)) {
        return submitted.editReply({ embeds: [errorEmbed('Hierarki Role', 'Role target lebih tinggi atau sejajar dengan role bot.')] });
    }

    const targetUser = await client.users.fetch(targetId).catch(() => null);
    if (targetUser) {
        await targetUser.send({
            embeds: [new EmbedBuilder().setTitle(`🔨 Kamu Di-Ban dari ${guild.name}`).setDescription(`**Alasan:** ${reason}`).setColor(getColor('error') || '#e74c3c').setTimestamp()]
        }).catch(() => {});
    }

    await guild.members.ban(targetId, {
        reason: `[${submitted.user.tag}] ${reason}`,
        deleteMessageSeconds: deleteDays * 86400,
    });

    const caseId = createCaseId('BAN');
    const tagText = targetUser?.tag || targetId;
    await recordModCase(client, guild.id, {
        caseId,
        type: 'BAN',
        targetId,
        targetTag: tagText,
        moderatorId: submitted.user.id,
        moderatorTag: submitted.user.tag,
        reason,
    });

    await logEvent({
        client,
        guildId: guild.id,
        eventType: EVENT_TYPES.MODERATION_BAN || 'memberBan',
        data: {
            description: `${tagText} banned (${caseId}) by ${submitted.user.tag}`,
            userId: targetId,
            channelId: submitted.channelId,
            fields: [
                { name: 'Case ID', value: `\`${caseId}\``, inline: true },
                { name: 'Target', value: `${tagText} (\`${targetId}\`)`, inline: true },
                { name: 'Reason', value: reason, inline: false },
            ],
        },
    }).catch(() => {});

    logger.info(`ModDash BAN [${caseId}]: ${tagText} (${targetId}) by ${submitted.user.tag}`);
    await submitted.editReply({ embeds: [successEmbed('Ban Berhasil', `✅ **${tagText}** (\`${caseId}\`) telah di-ban.`)] });
    await refreshDashboard(rootInteraction, guild, `Ban **${tagText}** (\`${caseId}\`)`);
}

async function handleKickModal(btnInteraction, rootInteraction, guild, client) {
    const modal = new ModalBuilder()
        .setCustomId('mod_modal_kick')
        .setTitle('Kick Member')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('target_id').setLabel('Target User ID').setStyle(TextInputStyle.Short).setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('reason').setLabel('Alasan Kick').setStyle(TextInputStyle.Paragraph).setMaxLength(500).setRequired(false)
            )
        );

    await btnInteraction.showModal(modal);
    const submitted = await btnInteraction.awaitModalSubmit({
        filter: i => i.customId === 'mod_modal_kick' && i.user.id === btnInteraction.user.id,
        time: 120_000,
    }).catch(() => null);
    if (!submitted) return;

    await submitted.deferReply({ flags: MessageFlags.Ephemeral });

    const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
    if (!me?.permissions.has(PermissionFlagsBits.KickMembers)) {
        return submitted.editReply({ embeds: [errorEmbed('Izin Kurang', 'Bot tidak memiliki izin **Kick Members**.')] });
    }

    const targetId = submitted.fields.getTextInputValue('target_id').trim();
    const reason = (submitted.fields.getTextInputValue('reason') || 'No reason provided').trim();
    if (!/^\d{15,22}$/.test(targetId)) {
        return submitted.editReply({ embeds: [errorEmbed('ID Tidak Valid', 'Masukkan User ID yang valid.')] });
    }

    const targetMember = await guild.members.fetch(targetId).catch(() => null);
    if (!targetMember) {
        return submitted.editReply({ embeds: [errorEmbed('Tidak Ditemukan', 'Member tidak ada di server ini.')] });
    }
    if (!targetMember.kickable || targetMember.roles.highest.position >= me.roles.highest.position) {
        return submitted.editReply({ embeds: [errorEmbed('Hierarki Role', 'Member tidak dapat di-kick oleh bot.')] });
    }

    await targetMember.send({
        embeds: [new EmbedBuilder().setTitle(`👢 Kamu Di-Kick dari ${guild.name}`).setDescription(`**Alasan:** ${reason}`).setColor(MOD_PANEL_COLOR).setTimestamp()]
    }).catch(() => {});

    await targetMember.kick(`[${submitted.user.tag}] ${reason}`);

    const caseId = createCaseId('KICK');
    await recordModCase(client, guild.id, {
        caseId,
        type: 'KICK',
        targetId,
        targetTag: targetMember.user.tag,
        moderatorId: submitted.user.id,
        moderatorTag: submitted.user.tag,
        reason,
    });

    logger.info(`ModDash KICK [${caseId}]: ${targetMember.user.tag} by ${submitted.user.tag}`);
    await submitted.editReply({ embeds: [successEmbed('Kick Berhasil', `✅ **${targetMember.user.tag}** (\`${caseId}\`) telah di-kick.`)] });
    await refreshDashboard(rootInteraction, guild, `Kick **${targetMember.user.tag}** (\`${caseId}\`)`);
}

async function handleDmModal(btnInteraction, rootInteraction, guild, client) {
    const modal = new ModalBuilder()
        .setCustomId('mod_modal_dm')
        .setTitle('Kirim DM ke User')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('target_id').setLabel('Target User ID').setStyle(TextInputStyle.Short).setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('message_text').setLabel('Isi Pesan DM').setStyle(TextInputStyle.Paragraph).setMaxLength(1500).setRequired(true)
            )
        );

    await btnInteraction.showModal(modal);
    const submitted = await btnInteraction.awaitModalSubmit({
        filter: i => i.customId === 'mod_modal_dm' && i.user.id === btnInteraction.user.id,
        time: 120_000,
    }).catch(() => null);
    if (!submitted) return;

    await submitted.deferReply({ flags: MessageFlags.Ephemeral });

    const targetId = submitted.fields.getTextInputValue('target_id').trim();
    const messageText = submitted.fields.getTextInputValue('message_text').trim();
    if (!/^\d{15,22}$/.test(targetId)) {
        return submitted.editReply({ embeds: [errorEmbed('ID Tidak Valid', 'Masukkan User ID yang valid.')] });
    }

    const targetUser = await client.users.fetch(targetId).catch(() => null);
    if (!targetUser) {
        return submitted.editReply({ embeds: [errorEmbed('Tidak Ditemukan', 'User tidak ditemukan.')] });
    }

    try {
        await targetUser.send({
            embeds: [new EmbedBuilder().setTitle(`✉️ Pesan dari Staff ${guild.name}`).setDescription(messageText).setColor(getColor('info') || '#3498db').setTimestamp()]
        });
    } catch {
        return submitted.editReply({ embeds: [errorEmbed('DM Gagal', `DM ke **${targetUser.tag}** gagal dikirim.`)] });
    }

    logger.info(`ModDash DM: to ${targetUser.tag} (${targetId}) by ${submitted.user.tag}`);
    await submitted.editReply({ embeds: [successEmbed('DM Terkirim', `✅ DM terkirim ke **${targetUser.tag}**.`)] });
    await refreshDashboard(rootInteraction, guild, `DM ke **${targetUser.tag}**`);
}

async function handlePurgeModal(btnInteraction, rootInteraction, guild, client) {
    const modal = new ModalBuilder()
        .setCustomId('mod_modal_purge')
        .setTitle('Purge Pesan Channel')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('amount').setLabel('Jumlah Pesan (1 - 100)').setStyle(TextInputStyle.Short).setValue('10').setMaxLength(3).setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('filter_user_id').setLabel('Filter User ID (Opsional)').setStyle(TextInputStyle.Short).setRequired(false)
            )
        );

    await btnInteraction.showModal(modal);
    const submitted = await btnInteraction.awaitModalSubmit({
        filter: i => i.customId === 'mod_modal_purge' && i.user.id === btnInteraction.user.id,
        time: 120_000,
    }).catch(() => null);
    if (!submitted) return;

    await submitted.deferReply({ flags: MessageFlags.Ephemeral });

    const channel = submitted.channel;
    const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
    if (!channel?.bulkDelete || !me?.permissions.has(PermissionFlagsBits.ManageMessages)) {
        return submitted.editReply({ embeds: [errorEmbed('Izin / Channel Error', 'Bot butuh izin **Manage Messages** di text channel ini.')] });
    }

    const amount = parseInt(submitted.fields.getTextInputValue('amount').trim(), 10);
    const filterUserId = submitted.fields.getTextInputValue('filter_user_id').trim();
    if (!Number.isFinite(amount) || amount < 1 || amount > 100) {
        return submitted.editReply({ embeds: [errorEmbed('Jumlah Tidak Valid', 'Masukkan angka 1 sampai 100.')] });
    }

    const fetched = await channel.messages.fetch({ limit: amount });
    const filtered = filterUserId ? fetched.filter(m => m.author?.id === filterUserId) : fetched;
    const deleted = await channel.bulkDelete(filtered, true);

    logger.info(`ModDash PURGE: ${deleted.size} msgs in #${channel.name} by ${submitted.user.tag}`);
    await submitted.editReply({ embeds: [successEmbed('Purge Selesai', `✅ Menghapus **${deleted.size}** pesan di <#${channel.id}>.`)] });
    await refreshDashboard(rootInteraction, guild, `Purge **${deleted.size}** pesan di <#${channel.id}>`);
}

async function handleSayModal(btnInteraction, rootInteraction, guild) {
    const modal = new ModalBuilder()
        .setCustomId('mod_modal_say')
        .setTitle('Kirim Pesan via Bot (Say)')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('say_text').setLabel('Isi Pesan').setStyle(TextInputStyle.Paragraph).setMaxLength(2000).setRequired(true)
            )
        );

    await btnInteraction.showModal(modal);
    const submitted = await btnInteraction.awaitModalSubmit({
        filter: i => i.customId === 'mod_modal_say' && i.user.id === btnInteraction.user.id,
        time: 120_000,
    }).catch(() => null);
    if (!submitted) return;

    await submitted.deferReply({ flags: MessageFlags.Ephemeral });
    const sayText = submitted.fields.getTextInputValue('say_text').trim();
    const channel = submitted.channel;
    if (!channel?.send) {
        return submitted.editReply({ embeds: [errorEmbed('Channel Error', 'Tidak dapat mengirim pesan di channel ini.')] });
    }

    await channel.send({ content: sayText });
    logger.info(`ModDash SAY in #${channel.name} by ${submitted.user.tag}`);
    await submitted.editReply({ embeds: [successEmbed('Pesan Terkirim', `✅ Pesan berhasil dikirim ke <#${channel.id}>.`)] });
    await refreshDashboard(rootInteraction, guild, `Say di <#${channel.id}>`);
}

async function handleMenuAction(selectInteraction, rootInteraction, guild, client) {
    const action = selectInteraction.values[0];

    if (action === 'lock' || action === 'unlock') {
        await selectInteraction.deferReply({ flags: MessageFlags.Ephemeral });
        const channel = selectInteraction.channel;
        const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
        if (!channel || channel.type !== ChannelType.GuildText || !me?.permissions.has(PermissionFlagsBits.ManageChannels)) {
            return selectInteraction.editReply({ embeds: [errorEmbed('Izin / Channel Error', 'Bot butuh izin **Manage Channels** di text channel ini.')] });
        }
        const isLock = action === 'lock';
        await channel.permissionOverwrites.edit(guild.roles.everyone, {
            SendMessages: isLock ? false : null,
        });
        logger.info(`ModDash ${action.toUpperCase()} #${channel.name} by ${selectInteraction.user.tag}`);
        await selectInteraction.editReply({
            embeds: [successEmbed(isLock ? 'Channel Locked' : 'Channel Unlocked', `✅ <#${channel.id}> berhasil di-${isLock ? 'lock' : 'unlock'}.`)]
        });
        await refreshDashboard(rootInteraction, guild, `${isLock ? 'Lock' : 'Unlock'} <#${channel.id}>`);
        return;
    }

    if (action === 'cases') {
        await selectInteraction.deferReply({ flags: MessageFlags.Ephemeral });
        const cases = await readArrayDb(client, getCasesKey(guild.id));
        const recent = cases.slice(-10).reverse();
        if (recent.length === 0) {
            return selectInteraction.editReply({ embeds: [infoEmbed('Moderation Cases', 'Belum ada case moderasi tercatat.')] });
        }
        const lines = recent.map(c => `• \`${c.caseId}\` **[${c.type}]** <@${c.targetId}> — ${c.reason}`);
        await selectInteraction.editReply({
            embeds: [infoEmbed('10 Case Moderasi Terakhir', lines.join('\n').slice(0, 3900))]
        });
        return;
    }

    const modalConfigs = {
        unban: {
            title: 'Unban User',
            fields: [
                { id: 'target_id', label: 'Target User ID', style: TextInputStyle.Short, required: true },
                { id: 'reason', label: 'Alasan Unban', style: TextInputStyle.Short, required: false },
            ],
        },
        untimeout: {
            title: 'Untimeout Member',
            fields: [
                { id: 'target_id', label: 'Target User ID', style: TextInputStyle.Short, required: true },
                { id: 'reason', label: 'Alasan Untimeout', style: TextInputStyle.Short, required: false },
            ],
        },
        warn: {
            title: 'Warn Member',
            fields: [
                { id: 'target_id', label: 'Target User ID', style: TextInputStyle.Short, required: true },
                { id: 'reason', label: 'Alasan Warning', style: TextInputStyle.Paragraph, required: true },
            ],
        },
        warnings: {
            title: 'Lihat Warnings User',
            fields: [
                { id: 'target_id', label: 'Target User ID', style: TextInputStyle.Short, required: true },
            ],
        },
        usernotes_add: {
            title: 'Tambah Usernote',
            fields: [
                { id: 'target_id', label: 'Target User ID', style: TextInputStyle.Short, required: true },
                { id: 'note', label: 'Catatan Internal', style: TextInputStyle.Paragraph, required: true },
            ],
        },
        usernotes_view: {
            title: 'Lihat Usernotes',
            fields: [
                { id: 'target_id', label: 'Target User ID', style: TextInputStyle.Short, required: true },
            ],
        },
        masskick: {
            title: 'Masskick (Pisahkan ID dengan spasi/koma)',
            fields: [
                { id: 'user_ids', label: 'Daftar User ID', style: TextInputStyle.Paragraph, required: true },
                { id: 'reason', label: 'Alasan Masskick', style: TextInputStyle.Short, required: false },
            ],
        },
        massban: {
            title: 'Massban (Pisahkan ID dengan spasi/koma)',
            fields: [
                { id: 'user_ids', label: 'Daftar User ID', style: TextInputStyle.Paragraph, required: true },
                { id: 'reason', label: 'Alasan Massban', style: TextInputStyle.Short, required: false },
            ],
        },
    };

    const cfg = modalConfigs[action];
    if (!cfg) return;

    const modalId = `mod_menu_modal_${action}`;
    const modal = new ModalBuilder()
        .setCustomId(modalId)
        .setTitle(cfg.title.slice(0, 45))
        .addComponents(
            ...cfg.fields.map(f =>
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId(f.id)
                        .setLabel(f.label.slice(0, 45))
                        .setStyle(f.style)
                        .setRequired(f.required)
                )
            )
        );

    await selectInteraction.showModal(modal);
    const submitted = await selectInteraction.awaitModalSubmit({
        filter: i => i.customId === modalId && i.user.id === selectInteraction.user.id,
        time: 120_000,
    }).catch(() => null);
    if (!submitted) return;

    await submitted.deferReply({ flags: MessageFlags.Ephemeral });

    if (action === 'unban') {
        const targetId = submitted.fields.getTextInputValue('target_id').trim();
        const reason = (submitted.fields.getTextInputValue('reason') || 'Unbanned via dashboard').trim();
        if (!/^\d{15,22}$/.test(targetId)) {
            return submitted.editReply({ embeds: [errorEmbed('ID Tidak Valid', 'Masukkan User ID yang valid.')] });
        }
        await guild.members.unban(targetId, `[${submitted.user.tag}] ${reason}`);
        const caseId = createCaseId('UNBAN');
        await recordModCase(client, guild.id, { caseId, type: 'UNBAN', targetId, moderatorId: submitted.user.id, moderatorTag: submitted.user.tag, reason });
        logger.info(`ModDash UNBAN [${caseId}]: ${targetId} by ${submitted.user.tag}`);
        await submitted.editReply({ embeds: [successEmbed('Unban Berhasil', `✅ User \`${targetId}\` (\`${caseId}\`) telah di-unban.`)] });
        await refreshDashboard(rootInteraction, guild, `Unban \`${targetId}\``);
        return;
    }

    if (action === 'untimeout') {
        const targetId = submitted.fields.getTextInputValue('target_id').trim();
        const reason = (submitted.fields.getTextInputValue('reason') || 'Timeout removed via dashboard').trim();
        const member = await guild.members.fetch(targetId).catch(() => null);
        if (!member) {
            return submitted.editReply({ embeds: [errorEmbed('Tidak Ditemukan', 'Member tidak ada di server ini.')] });
        }
        await member.timeout(null, `[${submitted.user.tag}] ${reason}`);
        const caseId = createCaseId('UNTIMEOUT');
        await recordModCase(client, guild.id, { caseId, type: 'UNTIMEOUT', targetId, targetTag: member.user.tag, moderatorId: submitted.user.id, moderatorTag: submitted.user.tag, reason });
        logger.info(`ModDash UNTIMEOUT: ${member.user.tag} by ${submitted.user.tag}`);
        await submitted.editReply({ embeds: [successEmbed('Untimeout Berhasil', `✅ Timeout **${member.user.tag}** dicabut.`)] });
        await refreshDashboard(rootInteraction, guild, `Untimeout **${member.user.tag}**`);
        return;
    }

    if (action === 'warn') {
        const targetId = submitted.fields.getTextInputValue('target_id').trim();
        const reason = submitted.fields.getTextInputValue('reason').trim();
        if (!/^\d{15,22}$/.test(targetId)) {
            return submitted.editReply({ embeds: [errorEmbed('ID Tidak Valid', 'Masukkan User ID yang valid.')] });
        }
        const key = getWarningsKey(guild.id, targetId);
        const list = await readArrayDb(client, key);
        const warnId = createCaseId('WARN');
        list.push({ id: warnId, reason, moderator: submitted.user.tag, at: Date.now() });
        await writeArrayDb(client, key, list);
        await recordModCase(client, guild.id, { caseId: warnId, type: 'WARN', targetId, moderatorId: submitted.user.id, moderatorTag: submitted.user.tag, reason });
        logger.info(`ModDash WARN [${warnId}]: ${targetId} by ${submitted.user.tag}`);
        await submitted.editReply({ embeds: [successEmbed('Warn Tercatat', `✅ Warning \`${warnId}\` ditambahkan ke \`${targetId}\` (Total: **${list.length}**).`)] });
        await refreshDashboard(rootInteraction, guild, `Warn \`${targetId}\` (\`${warnId}\`)`);
        return;
    }

    if (action === 'warnings') {
        const targetId = submitted.fields.getTextInputValue('target_id').trim();
        const list = await readArrayDb(client, getWarningsKey(guild.id, targetId));
        if (list.length === 0) {
            return submitted.editReply({ embeds: [infoEmbed('Warnings', `User \`${targetId}\` tidak memiliki warning.`)] });
        }
        const lines = list.map((w, idx) => `${idx + 1}. \`${w.id}\` — ${w.reason} *(oleh ${w.moderator})*`);
        await submitted.editReply({ embeds: [infoEmbed(`Warnings untuk ${targetId} (${list.length})`, lines.join('\n').slice(0, 3900))] });
        return;
    }

    if (action === 'usernotes_add') {
        const targetId = submitted.fields.getTextInputValue('target_id').trim();
        const note = submitted.fields.getTextInputValue('note').trim();
        if (!/^\d{15,22}$/.test(targetId)) {
            return submitted.editReply({ embeds: [errorEmbed('ID Tidak Valid', 'Masukkan User ID yang valid.')] });
        }
        const key = getNotesKey(guild.id, targetId);
        const list = await readArrayDb(client, key);
        const noteId = createCaseId('NOTE');
        list.push({ id: noteId, note, moderator: submitted.user.tag, at: Date.now() });
        await writeArrayDb(client, key, list);
        logger.info(`ModDash NOTE [${noteId}]: ${targetId} by ${submitted.user.tag}`);
        await submitted.editReply({ embeds: [successEmbed('Usernote Tersimpan', `✅ Catatan \`${noteId}\` disimpan untuk \`${targetId}\`.`)] });
        await refreshDashboard(rootInteraction, guild, `Note untuk \`${targetId}\``);
        return;
    }

    if (action === 'usernotes_view') {
        const targetId = submitted.fields.getTextInputValue('target_id').trim();
        const list = await readArrayDb(client, getNotesKey(guild.id, targetId));
        if (list.length === 0) {
            return submitted.editReply({ embeds: [infoEmbed('Usernotes', `Belum ada catatan untuk \`${targetId}\`.`)] });
        }
        const lines = list.map((n, idx) => `${idx + 1}. \`${n.id}\` — ${n.note} *(oleh ${n.moderator})*`);
        await submitted.editReply({ embeds: [infoEmbed(`Usernotes untuk ${targetId} (${list.length})`, lines.join('\n').slice(0, 3900))] });
        return;
    }

    if (action === 'masskick') {
        const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
        if (!me?.permissions.has(PermissionFlagsBits.KickMembers)) {
            return submitted.editReply({ embeds: [errorEmbed('Izin Kurang', 'Bot butuh izin **Kick Members**.')] });
        }
        const ids = parseUserIdsList(submitted.fields.getTextInputValue('user_ids'));
        const reason = (submitted.fields.getTextInputValue('reason') || 'Masskick via dashboard').trim();
        let successCount = 0;
        for (const id of ids) {
            if (id === submitted.user.id || id === client.user.id || id === guild.ownerId) continue;
            const member = await guild.members.fetch(id).catch(() => null);
            if (member?.kickable && member.roles.highest.position < me.roles.highest.position) {
                await member.kick(`[${submitted.user.tag}] ${reason}`).then(() => { successCount++; }).catch(() => {});
            }
        }
        logger.info(`ModDash MASSKICK: ${successCount}/${ids.length} by ${submitted.user.tag}`);
        await submitted.editReply({ embeds: [successEmbed('Masskick Selesai', `✅ Berhasil kick **${successCount}** dari **${ids.length}** ID.`)] });
        await refreshDashboard(rootInteraction, guild, `Masskick **${successCount}** member`);
        return;
    }

    if (action === 'massban') {
        const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
        if (!me?.permissions.has(PermissionFlagsBits.BanMembers)) {
            return submitted.editReply({ embeds: [errorEmbed('Izin Kurang', 'Bot butuh izin **Ban Members**.')] });
        }
        const ids = parseUserIdsList(submitted.fields.getTextInputValue('user_ids'));
        const reason = (submitted.fields.getTextInputValue('reason') || 'Massban via dashboard').trim();
        let successCount = 0;
        for (const id of ids) {
            if (id === submitted.user.id || id === client.user.id || id === guild.ownerId) continue;
            await guild.members.ban(id, { reason: `[${submitted.user.tag}] ${reason}` }).then(() => { successCount++; }).catch(() => {});
        }
        logger.info(`ModDash MASSBAN: ${successCount}/${ids.length} by ${submitted.user.tag}`);
        await submitted.editReply({ embeds: [successEmbed('Massban Selesai', `✅ Berhasil ban **${successCount}** dari **${ids.length}** ID.`)] });
        await refreshDashboard(rootInteraction, guild, `Massban **${successCount}** user`);
    }
}

export default {
    data: new SlashCommandBuilder()
        .setName('moddash')
        .setDescription('Open full interactive moderation dashboard')
        .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),

    async execute(interaction) {
        const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
        if (!deferSuccess) return;

        if (!interaction.inGuild() || !interaction.guild) {
            return InteractionHelper.safeEditReply(interaction, {
                embeds: [errorEmbed('Server Only', 'Perintah `/moddash` hanya bisa digunakan di dalam server.')]
            });
        }

        const guild = interaction.guild;
        const client = interaction.client;
        const payload = buildModDashboardPayload(guild);

        await startDashboardSession({
            interaction,
            ...payload,
            flags: MessageFlags.Ephemeral,
            selectMenuId: `mod_menu_action_${guild.id}`,
            buttonMatcher: (customId) =>
                customId === `mod_btn_ban_${guild.id}` ||
                customId === `mod_btn_kick_${guild.id}` ||
                customId === `mod_btn_dm_${guild.id}` ||
                customId === `mod_btn_purge_${guild.id}` ||
                customId === `mod_btn_say_${guild.id}`,
            onSelect: async (selectInteraction) => {
                await handleMenuAction(selectInteraction, interaction, guild, client);
            },
            onButton: async (btnInteraction) => {
                if (btnInteraction.customId === `mod_btn_ban_${guild.id}`) {
                    await handleBanModal(btnInteraction, interaction, guild, client);
                } else if (btnInteraction.customId === `mod_btn_kick_${guild.id}`) {
                    await handleKickModal(btnInteraction, interaction, guild, client);
                } else if (btnInteraction.customId === `mod_btn_dm_${guild.id}`) {
                    await handleDmModal(btnInteraction, interaction, guild, client);
                } else if (btnInteraction.customId === `mod_btn_purge_${guild.id}`) {
                    await handlePurgeModal(btnInteraction, interaction, guild, client);
                } else if (btnInteraction.customId === `mod_btn_say_${guild.id}`) {
                    await handleSayModal(btnInteraction, interaction, guild);
                }
            },
        });
    },
};
