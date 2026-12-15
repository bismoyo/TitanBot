import crypto from 'node:crypto';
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
    const lockStatusLabel = locked ? '🔒 Lock: Enable (Terkunci)' : '🔓 Lock: Disable (Terbuka)';

    const embed = new EmbedBuilder()
        .setTitle('🛡️ Moderation Dashboard')
        .setDescription(
            `Panel kontrol moderasi untuk **${guild.name}**\n` +
            `• **Channel:** ${channel ? `<#${channel.id}>` : '-'}\n` +
            `• **Status Lock:** ${lockStatusLabel}` +
            (statusNote ? `\n• **Terakhir:** ${statusNote}` : '')
        )
        .setColor(MOD_PANEL_COLOR)
        .addFields(
            { name: 'Member', value: '`Ban` • `Kick` • `Unban` • `Untimeout` • `DM`', inline: false },
            { name: 'Channel', value: '`Lock Toggle` • `Purge` • `Say`', inline: false },
            { name: 'Catatan & Riwayat', value: '`Warn` • `Warns` • `Note +` • `Notes` • `Cases`', inline: false },
            { name: 'Mass Action', value: '`Masskick` • `Massban`', inline: false },
        )
        .setFooter({ text: 'Sesi dashboard aktif 10 menit' })
        .setTimestamp();

    const row1 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`mod_btn_ban_${guild.id}`).setLabel('Ban').setEmoji('🔨').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`mod_btn_kick_${guild.id}`).setLabel('Kick').setEmoji('👢').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`mod_btn_unban_${guild.id}`).setLabel('Unban').setEmoji('♻️').setStyle(ButtonStyle.Success),
    );

    const row2 = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`mod_btn_lock_toggle_${guild.id}`)
            .setLabel(locked ? 'Lock: Enable' : 'Lock: Disable')
            .setEmoji(locked ? '🔒' : '🔓')
            .setStyle(locked ? ButtonStyle.Success : ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`mod_btn_purge_${guild.id}`).setLabel('Purge').setEmoji('🧹').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`mod_btn_say_${guild.id}`).setLabel('Say').setEmoji('📢').setStyle(ButtonStyle.Secondary),
    );

    const row3 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`mod_btn_warn_${guild.id}`).setLabel('Warn').setEmoji('⚠️').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`mod_btn_warnings_${guild.id}`).setLabel('Warns').setEmoji('📋').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`mod_btn_untimeout_${guild.id}`).setLabel('Untimeout').setEmoji('⏱️').setStyle(ButtonStyle.Secondary),
    );

    const row4 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`mod_btn_note_add_${guild.id}`).setLabel('Note +').setEmoji('📝').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`mod_btn_note_view_${guild.id}`).setLabel('Notes').setEmoji('🗂️').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`mod_btn_cases_${guild.id}`).setLabel('Cases').setEmoji('📁').setStyle(ButtonStyle.Secondary),
    );

    const row5 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`mod_btn_dm_${guild.id}`).setLabel('DM').setEmoji('✉️').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`mod_btn_masskick_${guild.id}`).setLabel('Masskick').setEmoji('🚨').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`mod_btn_massban_${guild.id}`).setLabel('Massban').setEmoji('⛔').setStyle(ButtonStyle.Danger),
    );

    return {
        embeds: [embed],
        components: [row1, row2, row3, row4, row5],
    };
}

async function refreshDashboard(rootInteraction, guild, channel, statusNote) {
    const payload = buildModDashboardPayload(guild, channel, statusNote);
    await InteractionHelper.safeEditReply(rootInteraction, {
        ...payload,
        flags: MessageFlags.Ephemeral,
    });
}

async function runModal(btnInteraction, modalId, title, fields) {
    const modal = new ModalBuilder()
        .setCustomId(modalId)
        .setTitle(title.slice(0, 45))
        .addComponents(
            ...fields.map(f =>
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId(f.id)
                        .setLabel(f.label.slice(0, 45))
                        .setStyle(f.style)
                        .setValue(f.value || '')
                        .setRequired(Boolean(f.required))
                )
            )
        );

    await btnInteraction.showModal(modal);
    return btnInteraction.awaitModalSubmit({
        filter: i => i.customId === modalId && i.user.id === btnInteraction.user.id,
        time: 120_000,
    }).catch(() => null);
}

async function handleButtonAction(btnInteraction, rootInteraction, guild, client) {
    const id = btnInteraction.customId;

    if (id === `mod_btn_lock_toggle_${guild.id}`) {
        if (btnInteraction.deferred || btnInteraction.replied) return;
        try {
            await btnInteraction.deferReply({ flags: MessageFlags.Ephemeral });
        } catch (err) {
            if (err?.code === 10062) return;
            throw err;
        }

        const channel = btnInteraction.channel;
        const everyoneRole = guild.roles.everyone;
        const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);

        if (
            !isSupportedLockChannel(channel) ||
            !everyoneRole ||
            !me?.permissions.has(PermissionFlagsBits.ManageChannels) ||
            !channel.permissionsFor(me)?.has(PermissionFlagsBits.ManageChannels)
        ) {
            return btnInteraction.editReply({
                embeds: [
                    errorEmbed(
                        'Permission / Channel Error',
                        'Aksi ini membutuhkan text/announcement channel dan izin **Manage Channels** untuk bot.'
                    ),
                ],
            });
        }

        const currentlyLocked = isChannelLockedForEveryone(guild, channel);
        const nextLockState = !currentlyLocked;

        try {
            await channel.permissionOverwrites.edit(
                everyoneRole,
                { SendMessages: nextLockState ? false : null },
                { reason: `Channel lock ${nextLockState ? 'enabled' : 'disabled'} by ${btnInteraction.user.tag}` }
            );
        } catch (err) {
            logger.error(`ModDash LOCK TOGGLE failed in #${channel.name}:`, err);
            return btnInteraction.editReply({
                embeds: [
                    errorEmbed(
                        'Channel Lock Error',
                        `Gagal mengubah status lock ${channel}: ${err.message}`
                    ),
                ],
            });
        }

        const caseId = createCaseId(nextLockState ? 'LOCK' : 'UNLOCK');
        await recordModCase(client, guild.id, {
            caseId,
            type: nextLockState ? 'LOCK' : 'UNLOCK',
            targetId: channel.id,
            targetTag: `#${channel.name}`,
            moderatorId: btnInteraction.user.id,
            moderatorTag: btnInteraction.user.tag,
            reason: `Toggle via dashboard (${nextLockState ? 'Lock: Enable' : 'Lock: Disable'})`,
        });

        logger.info(`ModDash LOCK_TOGGLE [${caseId}] #${channel.name} -> ${nextLockState ? 'ENABLE' : 'DISABLE'} by ${btnInteraction.user.tag}`);

        await btnInteraction.editReply({
            embeds: [
                successEmbed(
                    nextLockState ? '🔒 **Channel Lock Enabled**' : '🔓 **Channel Lock Disabled**',
                    `${channel} sekarang berstatus **${nextLockState ? 'Lock: Enable (Terkunci)' : 'Lock: Disable (Terbuka)'}**.`
                ),
            ],
        });
        await refreshDashboard(
            rootInteraction,
            guild,
            channel,
            `${nextLockState ? 'Lock: Enable' : 'Lock: Disable'} di <#${channel.id}> (\`${caseId}\`)`
        );
        return;
    }

    if (id === `mod_btn_cases_${guild.id}`) {
        if (btnInteraction.deferred || btnInteraction.replied) return;
        try {
            await btnInteraction.deferReply({ flags: MessageFlags.Ephemeral });
        } catch (err) {
            if (err?.code === 10062) return;
            throw err;
        }
        const cases = await readArrayDb(client, getCasesKey(guild.id));
        const recent = cases.slice(-10).reverse();
        if (recent.length === 0) {
            return btnInteraction.editReply({ embeds: [infoEmbed('Moderation Cases', 'Belum ada case moderasi tercatat.')] });
        }
        const lines = recent.map(c => {
            const targetDisplay = c.targetTag?.startsWith('#') ? `<#${c.targetId}>` : `<@${c.targetId}>`;
            return `• \`${c.caseId}\` **[${c.type}]** ${targetDisplay} — ${c.reason}`;
        });
        await btnInteraction.editReply({ embeds: [infoEmbed('10 Case Moderasi Terakhir', lines.join('\n').slice(0, 3900))] });
        return;
    }

    if (id === `mod_btn_ban_${guild.id}`) {
        const submitted = await runModal(btnInteraction, 'mod_m_ban', 'Ban Member', [
            { id: 'target_id', label: 'Target User ID', style: TextInputStyle.Short, required: true },
            { id: 'reason', label: 'Alasan Ban', style: TextInputStyle.Paragraph, required: false },
            { id: 'delete_days', label: 'Hapus Pesan (0 - 7 hari)', style: TextInputStyle.Short, value: '0', required: false },
        ]);
        if (!submitted) return;
        if (!(await safeModalDeferReply(submitted))) return;

        const targetId = submitted.fields.getTextInputValue('target_id').trim();
        const reason = (submitted.fields.getTextInputValue('reason') || 'No reason provided').trim();
        const rawDays = parseInt(submitted.fields.getTextInputValue('delete_days') || '0', 10);
        const deleteDays = Number.isFinite(rawDays) ? Math.min(7, Math.max(0, rawDays)) : 0;

        const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
        if (!me?.permissions.has(PermissionFlagsBits.BanMembers)) {
            return submitted.editReply({ embeds: [errorEmbed('Izin Kurang', 'Bot tidak memiliki izin **Ban Members**.')] });
        }
        if (!/^\d{15,22}$/.test(targetId) || targetId === submitted.user.id || targetId === client.user.id || targetId === guild.ownerId) {
            return submitted.editReply({ embeds: [errorEmbed('Target Tidak Valid', 'User ID tidak valid atau dilindungi.')] });
        }
        const targetMember = await guild.members.fetch(targetId).catch(() => null);
        if (targetMember && (!targetMember.bannable || targetMember.roles.highest.position >= me.roles.highest.position)) {
            return submitted.editReply({ embeds: [errorEmbed('Hierarki Role', 'Role target lebih tinggi atau sejajar dengan role bot.')] });
        }
        const targetUser = await client.users.fetch(targetId).catch(() => null);
        if (targetUser) {
            await targetUser.send({ embeds: [new EmbedBuilder().setTitle(`🔨 Kamu Di-Ban dari ${guild.name}`).setDescription(`**Alasan:** ${reason}`).setColor(getColor('error') || '#e74c3c').setTimestamp()] }).catch(() => {});
        }
        await guild.members.ban(targetId, { reason: `[${submitted.user.tag}] ${reason}`, deleteMessageSeconds: deleteDays * 86400 });
        const caseId = createCaseId('BAN');
        const tagText = targetUser?.tag || targetId;
        await recordModCase(client, guild.id, { caseId, type: 'BAN', targetId, targetTag: tagText, moderatorId: submitted.user.id, moderatorTag: submitted.user.tag, reason });
        await logEvent({
            client, guildId: guild.id, eventType: EVENT_TYPES.MODERATION_BAN || 'memberBan',
            data: { description: `${tagText} banned (${caseId}) by ${submitted.user.tag}`, userId: targetId, channelId: submitted.channelId, fields: [{ name: 'Case ID', value: `\`${caseId}\``, inline: true }, { name: 'Reason', value: reason, inline: false }] },
        }).catch(() => {});
        logger.info(`ModDash BAN [${caseId}]: ${tagText} by ${submitted.user.tag}`);
        await submitted.editReply({ embeds: [successEmbed('Ban Berhasil', `✅ **${tagText}** (\`${caseId}\`) telah di-ban.`)] });
        await refreshDashboard(rootInteraction, guild, submitted.channel, `Ban **${tagText}** (\`${caseId}\`)`);
        return;
    }

    if (id === `mod_btn_kick_${guild.id}`) {
        const submitted = await runModal(btnInteraction, 'mod_m_kick', 'Kick Member', [
            { id: 'target_id', label: 'Target User ID', style: TextInputStyle.Short, required: true },
            { id: 'reason', label: 'Alasan Kick', style: TextInputStyle.Paragraph, required: false },
        ]);
        if (!submitted) return;
        if (!(await safeModalDeferReply(submitted))) return;

        const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
        if (!me?.permissions.has(PermissionFlagsBits.KickMembers)) {
            return submitted.editReply({ embeds: [errorEmbed('Izin Kurang', 'Bot tidak memiliki izin **Kick Members**.')] });
        }
        const targetId = submitted.fields.getTextInputValue('target_id').trim();
        const reason = (submitted.fields.getTextInputValue('reason') || 'No reason provided').trim();
        const member = await guild.members.fetch(targetId).catch(() => null);
        if (!member || !member.kickable || member.roles.highest.position >= me.roles.highest.position) {
            return submitted.editReply({ embeds: [errorEmbed('Gagal Kick', 'Member tidak ditemukan atau tidak bisa di-kick.')] });
        }
        await member.send({ embeds: [new EmbedBuilder().setTitle(`👢 Kamu Di-Kick dari ${guild.name}`).setDescription(`**Alasan:** ${reason}`).setColor(MOD_PANEL_COLOR).setTimestamp()] }).catch(() => {});
        await member.kick(`[${submitted.user.tag}] ${reason}`);
        const caseId = createCaseId('KICK');
        await recordModCase(client, guild.id, { caseId, type: 'KICK', targetId, targetTag: member.user.tag, moderatorId: submitted.user.id, moderatorTag: submitted.user.tag, reason });
        logger.info(`ModDash KICK [${caseId}]: ${member.user.tag} by ${submitted.user.tag}`);
        await submitted.editReply({ embeds: [successEmbed('Kick Berhasil', `✅ **${member.user.tag}** (\`${caseId}\`) telah di-kick.`)] });
        await refreshDashboard(rootInteraction, guild, submitted.channel, `Kick **${member.user.tag}**`);
        return;
    }

    if (id === `mod_btn_dm_${guild.id}`) {
        const submitted = await runModal(btnInteraction, 'mod_m_dm', 'Kirim DM ke User', [
            { id: 'target_id', label: 'Target User ID', style: TextInputStyle.Short, required: true },
            { id: 'msg', label: 'Isi Pesan DM', style: TextInputStyle.Paragraph, required: true },
        ]);
        if (!submitted) return;
        if (!(await safeModalDeferReply(submitted))) return;

        const targetId = submitted.fields.getTextInputValue('target_id').trim();
        const msg = submitted.fields.getTextInputValue('msg').trim();
        const user = await client.users.fetch(targetId).catch(() => null);
        if (!user) return submitted.editReply({ embeds: [errorEmbed('Tidak Ditemukan', 'User tidak ditemukan.')] });

        await user.send({ embeds: [new EmbedBuilder().setTitle(`✉️ Pesan dari Staff ${guild.name}`).setDescription(msg).setColor(getColor('info') || '#3498db').setTimestamp()] })
            .then(async () => {
                logger.info(`ModDash DM to ${user.tag} by ${submitted.user.tag}`);
                await submitted.editReply({ embeds: [successEmbed('DM Terkirim', `✅ DM terkirim ke **${user.tag}**.`)] });
                await refreshDashboard(rootInteraction, guild, submitted.channel, `DM ke **${user.tag}**`);
            })
            .catch(async () => {
                await submitted.editReply({ embeds: [errorEmbed('DM Gagal', `DM ke **${user.tag}** gagal dikirim.`)] });
            });
        return;
    }

    if (id === `mod_btn_purge_${guild.id}`) {
        const submitted = await runModal(btnInteraction, 'mod_m_purge', 'Purge Pesan Channel', [
            { id: 'amount', label: 'Jumlah Pesan (1 - 100)', style: TextInputStyle.Short, value: '10', required: true },
            { id: 'filter_id', label: 'Filter User ID (Opsional)', style: TextInputStyle.Short, required: false },
        ]);
        if (!submitted) return;
        if (!(await safeModalDeferReply(submitted))) return;

        const channel = submitted.channel;
        const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
        if (!channel?.bulkDelete || !me?.permissions.has(PermissionFlagsBits.ManageMessages)) {
            return submitted.editReply({ embeds: [errorEmbed('Izin / Channel Error', 'Bot butuh izin **Manage Messages**.')] });
        }
        const amount = parseInt(submitted.fields.getTextInputValue('amount').trim(), 10);
        const filterId = submitted.fields.getTextInputValue('filter_id').trim();
        if (!Number.isFinite(amount) || amount < 1 || amount > 100) {
            return submitted.editReply({ embeds: [errorEmbed('Jumlah Tidak Valid', 'Masukkan angka 1 sampai 100.')] });
        }
        const fetched = await channel.messages.fetch({ limit: amount });
        const filtered = filterId ? fetched.filter(m => m.author?.id === filterId) : fetched;
        const deleted = await channel.bulkDelete(filtered, true);
        logger.info(`ModDash PURGE: ${deleted.size} in #${channel.name} by ${submitted.user.tag}`);
        await submitted.editReply({ embeds: [successEmbed('Purge Selesai', `✅ Menghapus **${deleted.size}** pesan di <#${channel.id}>.`)] });
        await refreshDashboard(rootInteraction, guild, channel, `Purge **${deleted.size}** pesan`);
        return;
    }

    if (id === `mod_btn_say_${guild.id}`) {
        const submitted = await runModal(btnInteraction, 'mod_m_say', 'Kirim Pesan (Say)', [
            { id: 'text', label: 'Isi Pesan', style: TextInputStyle.Paragraph, required: true },
        ]);
        if (!submitted) return;
        if (!(await safeModalDeferReply(submitted))) return;

        const text = submitted.fields.getTextInputValue('text').trim();
        if (!submitted.channel?.send) return submitted.editReply({ embeds: [errorEmbed('Channel Error', 'Tidak bisa mengirim pesan di channel ini.')] });
        await submitted.channel.send({ content: text });
        logger.info(`ModDash SAY in #${submitted.channel.name} by ${submitted.user.tag}`);
        await submitted.editReply({ embeds: [successEmbed('Terkirim', `✅ Pesan dikirim ke <#${submitted.channelId}>.`)] });
        await refreshDashboard(rootInteraction, guild, submitted.channel, `Say di <#${submitted.channelId}>`);
        return;
    }

    if (id === `mod_btn_untimeout_${guild.id}`) {
        const submitted = await runModal(btnInteraction, 'mod_m_untimeout', 'Untimeout Member', [
            { id: 'target_id', label: 'Target User ID', style: TextInputStyle.Short, required: true },
            { id: 'reason', label: 'Alasan', style: TextInputStyle.Short, required: false },
        ]);
        if (!submitted) return;
        if (!(await safeModalDeferReply(submitted))) return;

        const targetId = submitted.fields.getTextInputValue('target_id').trim();
        const reason = (submitted.fields.getTextInputValue('reason') || 'Untimeout via dashboard').trim();
        const member = await guild.members.fetch(targetId).catch(() => null);
        if (!member) return submitted.editReply({ embeds: [errorEmbed('Tidak Ditemukan', 'Member tidak ditemukan.')] });
        await member.timeout(null, `[${submitted.user.tag}] ${reason}`);
        const caseId = createCaseId('UNTIMEOUT');
        await recordModCase(client, guild.id, { caseId, type: 'UNTIMEOUT', targetId, targetTag: member.user.tag, moderatorId: submitted.user.id, moderatorTag: submitted.user.tag, reason });
        await submitted.editReply({ embeds: [successEmbed('Untimeout Berhasil', `✅ Timeout **${member.user.tag}** dicabut.`)] });
        await refreshDashboard(rootInteraction, guild, submitted.channel, `Untimeout **${member.user.tag}**`);
        return;
    }

    if (id === `mod_btn_warn_${guild.id}`) {
        const submitted = await runModal(btnInteraction, 'mod_m_warn', 'Warn Member', [
            { id: 'target_id', label: 'Target User ID', style: TextInputStyle.Short, required: true },
            { id: 'reason', label: 'Alasan Warning', style: TextInputStyle.Paragraph, required: true },
        ]);
        if (!submitted) return;
        if (!(await safeModalDeferReply(submitted))) return;

        const targetId = submitted.fields.getTextInputValue('target_id').trim();
        const reason = submitted.fields.getTextInputValue('reason').trim();
        if (!/^\d{15,22}$/.test(targetId)) return submitted.editReply({ embeds: [errorEmbed('ID Tidak Valid', 'Masukkan User ID yang valid.')] });
        const list = await readArrayDb(client, getWarningsKey(guild.id, targetId));
        const warnId = createCaseId('WARN');
        list.push({ id: warnId, reason, moderator: submitted.user.tag, at: Date.now() });
        await writeArrayDb(client, getWarningsKey(guild.id, targetId), list);
        await recordModCase(client, guild.id, { caseId: warnId, type: 'WARN', targetId, moderatorId: submitted.user.id, moderatorTag: submitted.user.tag, reason });
        await submitted.editReply({ embeds: [successEmbed('Warn Tercatat', `✅ Warning \`${warnId}\` ditambahkan (Total: **${list.length}**).`)] });
        await refreshDashboard(rootInteraction, guild, submitted.channel, `Warn \`${targetId}\``);
        return;
    }

    if (id === `mod_btn_warnings_${guild.id}`) {
        const submitted = await runModal(btnInteraction, 'mod_m_warnings', 'Lihat Warnings', [
            { id: 'target_id', label: 'Target User ID', style: TextInputStyle.Short, required: true },
        ]);
        if (!submitted) return;
        if (!(await safeModalDeferReply(submitted))) return;

        const targetId = submitted.fields.getTextInputValue('target_id').trim();
        const list = await readArrayDb(client, getWarningsKey(guild.id, targetId));
        if (!list.length) return submitted.editReply({ embeds: [infoEmbed('Warnings', `Tidak ada warning untuk \`${targetId}\`.`)] });
        const lines = list.map((w, i) => `${i + 1}. \`${w.id}\` — ${w.reason} *(oleh ${w.moderator})*`);
        await submitted.editReply({ embeds: [infoEmbed(`Warnings ${targetId} (${list.length})`, lines.join('\n').slice(0, 3900))] });
        return;
    }

    if (id === `mod_btn_note_add_${guild.id}`) {
        const submitted = await runModal(btnInteraction, 'mod_m_note_add', 'Tambah Usernote', [
            { id: 'target_id', label: 'Target User ID', style: TextInputStyle.Short, required: true },
            { id: 'note', label: 'Catatan Internal', style: TextInputStyle.Paragraph, required: true },
        ]);
        if (!submitted) return;
        if (!(await safeModalDeferReply(submitted))) return;

        const targetId = submitted.fields.getTextInputValue('target_id').trim();
        const note = submitted.fields.getTextInputValue('note').trim();
        if (!/^\d{15,22}$/.test(targetId)) return submitted.editReply({ embeds: [errorEmbed('ID Tidak Valid', 'Masukkan User ID yang valid.')] });
        const list = await readArrayDb(client, getNotesKey(guild.id, targetId));
        const noteId = createCaseId('NOTE');
        list.push({ id: noteId, note, moderator: submitted.user.tag, at: Date.now() });
        await writeArrayDb(client, getNotesKey(guild.id, targetId), list);
        await submitted.editReply({ embeds: [successEmbed('Usernote Tersimpan', `✅ Catatan \`${noteId}\` disimpan untuk \`${targetId}\`.`)] });
        await refreshDashboard(rootInteraction, guild, submitted.channel, `Note untuk \`${targetId}\``);
        return;
    }

    if (id === `mod_btn_note_view_${guild.id}`) {
        const submitted = await runModal(btnInteraction, 'mod_m_note_view', 'Lihat Usernotes', [
            { id: 'target_id', label: 'Target User ID', style: TextInputStyle.Short, required: true },
        ]);
        if (!submitted) return;
        if (!(await safeModalDeferReply(submitted))) return;

        const targetId = submitted.fields.getTextInputValue('target_id').trim();
        const list = await readArrayDb(client, getNotesKey(guild.id, targetId));
        if (!list.length) return submitted.editReply({ embeds: [infoEmbed('Usernotes', `Belum ada note untuk \`${targetId}\`.`)] });
        const lines = list.map((n, i) => `${i + 1}. \`${n.id}\` — ${n.note} *(oleh ${n.moderator})*`);
        await submitted.editReply({ embeds: [infoEmbed(`Usernotes ${targetId} (${list.length})`, lines.join('\n').slice(0, 3900))] });
        return;
    }

    if (id === `mod_btn_unban_${guild.id}`) {
        const submitted = await runModal(btnInteraction, 'mod_m_unban', 'Unban User', [
            { id: 'target_id', label: 'Target User ID', style: TextInputStyle.Short, required: true },
            { id: 'reason', label: 'Alasan Unban', style: TextInputStyle.Short, required: false },
        ]);
        if (!submitted) return;
        if (!(await safeModalDeferReply(submitted))) return;

        const targetId = submitted.fields.getTextInputValue('target_id').trim();
        const reason = (submitted.fields.getTextInputValue('reason') || 'Unban via dashboard').trim();

        const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
        if (!me?.permissions.has(PermissionFlagsBits.BanMembers)) {
            return submitted.editReply({ embeds: [errorEmbed('Izin Kurang', 'Bot tidak memiliki izin **Ban Members**.')] });
        }
        if (!/^\d{15,22}$/.test(targetId)) {
            return submitted.editReply({ embeds: [errorEmbed('ID Tidak Valid', 'Masukkan User ID yang valid (15-22 digit).')] });
        }

        try {
            await guild.members.unban(targetId, `[${submitted.user.tag}] ${reason}`);
        } catch (err) {
            logger.warn(`ModDash UNBAN failed for ${targetId} by ${submitted.user.tag}:`, err);
            const message =
                err?.code === 10026
                    ? `User ID \`${targetId}\` tidak ditemukan pada daftar ban server ini.`
                    : `Gagal melakukan unban untuk \`${targetId}\`: ${err.message || 'Unknown error'}`;
            return submitted.editReply({ embeds: [errorEmbed('Gagal Unban', message)] });
        }

        const caseId = createCaseId('UNBAN');
        await recordModCase(client, guild.id, {
            caseId,
            type: 'UNBAN',
            targetId,
            moderatorId: submitted.user.id,
            moderatorTag: submitted.user.tag,
            reason,
        });
        logger.info(`ModDash UNBAN [${caseId}]: ${targetId} by ${submitted.user.tag}`);
        await submitted.editReply({ embeds: [successEmbed('Unban Berhasil', `✅ User \`${targetId}\` (\`${caseId}\`) telah di-unban.`)] });
        await refreshDashboard(rootInteraction, guild, submitted.channel, `Unban \`${targetId}\``);
        return;
    }

    if (id === `mod_btn_masskick_${guild.id}`) {
        const submitted = await runModal(btnInteraction, 'mod_m_masskick', 'Masskick', [
            { id: 'ids', label: 'Daftar User ID (spasi/koma)', style: TextInputStyle.Paragraph, required: true },
            { id: 'reason', label: 'Alasan', style: TextInputStyle.Short, required: false },
        ]);
        if (!submitted) return;
        if (!(await safeModalDeferReply(submitted))) return;

        const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
        if (!me?.permissions.has(PermissionFlagsBits.KickMembers)) return submitted.editReply({ embeds: [errorEmbed('Izin Kurang', 'Bot butuh izin **Kick Members**.')] });
        const ids = parseUserIdsList(submitted.fields.getTextInputValue('ids'));
        const reason = (submitted.fields.getTextInputValue('reason') || 'Masskick via dashboard').trim();
        let ok = 0;
        for (const uid of ids) {
            if (uid === submitted.user.id || uid === client.user.id || uid === guild.ownerId) continue;
            const m = await guild.members.fetch(uid).catch(() => null);
            if (m?.kickable && m.roles.highest.position < me.roles.highest.position) {
                await m.kick(`[${submitted.user.tag}] ${reason}`).then(() => { ok++; }).catch(() => {});
            }
        }
        await submitted.editReply({ embeds: [successEmbed('Masskick Selesai', `✅ Berhasil kick **${ok}** dari **${ids.length}** ID.`)] });
        await refreshDashboard(rootInteraction, guild, submitted.channel, `Masskick **${ok}** member`);
        return;
    }

    if (id === `mod_btn_massban_${guild.id}`) {
        const submitted = await runModal(btnInteraction, 'mod_m_massban', 'Massban', [
            { id: 'ids', label: 'Daftar User ID (spasi/koma)', style: TextInputStyle.Paragraph, required: true },
            { id: 'reason', label: 'Alasan', style: TextInputStyle.Short, required: false },
        ]);
        if (!submitted) return;
        if (!(await safeModalDeferReply(submitted))) return;

        const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
        if (!me?.permissions.has(PermissionFlagsBits.BanMembers)) return submitted.editReply({ embeds: [errorEmbed('Izin Kurang', 'Bot butuh izin **Ban Members**.')] });
        const ids = parseUserIdsList(submitted.fields.getTextInputValue('ids'));
        const reason = (submitted.fields.getTextInputValue('reason') || 'Massban via dashboard').trim();
        let ok = 0;
        for (const uid of ids) {
            if (uid === submitted.user.id || uid === client.user.id || uid === guild.ownerId) continue;
            await guild.members.ban(uid, { reason: `[${submitted.user.tag}] ${reason}` }).then(() => { ok++; }).catch(() => {});
        }
        await submitted.editReply({ embeds: [successEmbed('Massban Selesai', `✅ Berhasil ban **${ok}** dari **${ids.length}** ID.`)] });
        await refreshDashboard(rootInteraction, guild, submitted.channel, `Massban **${ok}** user`);
    }
}

export default {
    data: new SlashCommandBuilder()
        .setName('moddash')
        .setDescription('Open full-button interactive moderation dashboard')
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
        const payload = buildModDashboardPayload(guild, interaction.channel);
        const buttonPrefix = `mod_btn_`;
        const buttonSuffix = `_${guild.id}`;

        await startDashboardSession({
            interaction,
            ...payload,
            flags: MessageFlags.Ephemeral,
            buttonMatcher: (customId) => customId.startsWith(buttonPrefix) && customId.endsWith(buttonSuffix),
            onButton: async (btnInteraction) => {
                await handleButtonAction(btnInteraction, interaction, guild, client);
            },
        });
    },
};
