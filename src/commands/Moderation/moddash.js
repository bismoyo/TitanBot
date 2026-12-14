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
} from 'discord.js';
import { successEmbed, errorEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { startDashboardSession } from '../../utils/dashboardSession.js';
import { logEvent, EVENT_TYPES } from '../../services/loggingService.js';
import { getColor } from '../../config/bot.js';

const MOD_PANEL_COLOR = '#e67e22';

function buildModDashboardPayload(guild, statusNote = null) {
    const embed = new EmbedBuilder()
        .setTitle('🛡️ Moderation Dashboard')
        .setDescription(
            `Panel kontrol moderasi cepat untuk **${guild.name}**.\n` +
            'Pilih tombol aksi di bawah untuk membuka form input tanpa mengetik banyak parameter.' +
            (statusNote ? `\n\n**Aktivitas Terakhir:** ${statusNote}` : '')
        )
        .setColor(MOD_PANEL_COLOR)
        .addFields(
            { name: '🔨 Ban', value: 'Ban user via ID + alasan & hapus pesan', inline: true },
            { name: '👢 Kick', value: 'Keluarkan member via ID + alasan', inline: true },
            { name: '✉️ DM', value: 'Kirim pesan DM ke user via ID', inline: true },
            { name: '🧹 Purge', value: 'Hapus pesan massal di channel ini', inline: true },
            { name: 'Server', value: `\`${guild.id}\``, inline: true },
            { name: 'Member Count', value: `\`${guild.memberCount}\``, inline: true },
        )
        .setFooter({ text: 'Dashboard aktif selama 10 menit' })
        .setTimestamp();

    const row = new ActionRowBuilder().addComponents(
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
    );

    return {
        embeds: [embed],
        components: [row],
    };
}

async function refreshDashboard(rootInteraction, guild, statusNote) {
    const payload = buildModDashboardPayload(guild, statusNote);
    await InteractionHelper.safeEditReply(rootInteraction, {
        ...payload,
        flags: MessageFlags.Ephemeral,
    });
}

async function handleBanModal(btnInteraction, rootInteraction, guild, client) {
    const modal = new ModalBuilder()
        .setCustomId('mod_modal_ban')
        .setTitle('Ban Member')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('target_id')
                    .setLabel('Target User ID')
                    .setStyle(TextInputStyle.Short)
                    .setPlaceholder('Contoh: 123456789012345678')
                    .setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('reason')
                    .setLabel('Alasan Ban')
                    .setStyle(TextInputStyle.Paragraph)
                    .setPlaceholder('Alasan pelanggaran...')
                    .setMaxLength(500)
                    .setRequired(false)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('delete_days')
                    .setLabel('Hapus Pesan (0 - 7 hari)')
                    .setStyle(TextInputStyle.Short)
                    .setValue('0')
                    .setMaxLength(1)
                    .setRequired(false)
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
        return submitted.editReply({ embeds: [errorEmbed('Target Ditolak', 'Target tidak dapat di-ban melalui aksi ini.')] });
    }

    const targetMember = await guild.members.fetch(targetId).catch(() => null);
    if (targetMember) {
        if (
            submitted.user.id !== guild.ownerId &&
            submitted.member?.roles?.highest &&
            targetMember.roles.highest.position >= submitted.member.roles.highest.position
        ) {
            return submitted.editReply({ embeds: [errorEmbed('Hierarki Role', 'Role target sejajar atau lebih tinggi dari role kamu.')] });
        }
        if (!targetMember.bannable || targetMember.roles.highest.position >= me.roles.highest.position) {
            return submitted.editReply({ embeds: [errorEmbed('Hierarki Role', 'Role target lebih tinggi atau sejajar dengan role bot.')] });
        }
    }

    const targetUser = await client.users.fetch(targetId).catch(() => null);
    if (targetUser) {
        await targetUser.send({
            embeds: [
                new EmbedBuilder()
                    .setTitle(`🔨 Kamu Di-Ban dari ${guild.name}`)
                    .setDescription(`**Alasan:** ${reason}`)
                    .setColor(getColor('error') || '#e74c3c')
                    .setTimestamp()
            ]
        }).catch(() => {});
    }

    await guild.members.ban(targetId, {
        reason: `[${submitted.user.tag}] ${reason}`,
        deleteMessageSeconds: deleteDays * 86400,
    });

    const tagText = targetUser?.tag || targetId;
    logger.info(`ModDash BAN: ${tagText} (${targetId}) by ${submitted.user.tag} in ${guild.id} | reason: ${reason}`);
    await logEvent({
        client,
        guildId: guild.id,
        eventType: EVENT_TYPES.MODERATION_BAN || 'memberBan',
        data: {
            description: `${tagText} banned via dashboard by ${submitted.user.tag}`,
            userId: targetId,
            channelId: submitted.channelId,
            fields: [
                { name: 'Target', value: `${tagText} (\`${targetId}\`)`, inline: true },
                { name: 'Moderator', value: submitted.user.tag, inline: true },
                { name: 'Reason', value: reason, inline: false },
            ],
        },
    }).catch(() => {});

    await submitted.editReply({ embeds: [successEmbed('Ban Berhasil', `✅ **${tagText}** (\`${targetId}\`) telah di-ban.`)] });
    await refreshDashboard(rootInteraction, guild, `Ban **${tagText}** (${reason})`);
}

async function handleKickModal(btnInteraction, rootInteraction, guild, client) {
    const modal = new ModalBuilder()
        .setCustomId('mod_modal_kick')
        .setTitle('Kick Member')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('target_id')
                    .setLabel('Target User ID')
                    .setStyle(TextInputStyle.Short)
                    .setPlaceholder('Contoh: 123456789012345678')
                    .setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('reason')
                    .setLabel('Alasan Kick')
                    .setStyle(TextInputStyle.Paragraph)
                    .setPlaceholder('Alasan kick...')
                    .setMaxLength(500)
                    .setRequired(false)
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
        return submitted.editReply({ embeds: [errorEmbed('ID Tidak Valid', 'Masukkan User ID Discord yang valid.')] });
    }
    if (targetId === submitted.user.id || targetId === client.user.id || targetId === guild.ownerId) {
        return submitted.editReply({ embeds: [errorEmbed('Target Ditolak', 'Target tidak dapat di-kick melalui aksi ini.')] });
    }

    const targetMember = await guild.members.fetch(targetId).catch(() => null);
    if (!targetMember) {
        return submitted.editReply({ embeds: [errorEmbed('Member Tidak Ditemukan', 'Member tidak berada di server ini.')] });
    }

    if (
        submitted.user.id !== guild.ownerId &&
        submitted.member?.roles?.highest &&
        targetMember.roles.highest.position >= submitted.member.roles.highest.position
    ) {
        return submitted.editReply({ embeds: [errorEmbed('Hierarki Role', 'Role target sejajar atau lebih tinggi dari role kamu.')] });
    }

    if (!targetMember.kickable || targetMember.roles.highest.position >= me.roles.highest.position) {
        return submitted.editReply({ embeds: [errorEmbed('Hierarki Role', 'Role target lebih tinggi atau sejajar dengan role bot.')] });
    }

    await targetMember.send({
        embeds: [
            new EmbedBuilder()
                .setTitle(`👢 Kamu Di-Kick dari ${guild.name}`)
                .setDescription(`**Alasan:** ${reason}`)
                .setColor(MOD_PANEL_COLOR)
                .setTimestamp()
        ]
    }).catch(() => {});

    await targetMember.kick(`[${submitted.user.tag}] ${reason}`);

    logger.info(`ModDash KICK: ${targetMember.user.tag} (${targetId}) by ${submitted.user.tag} in ${guild.id} | reason: ${reason}`);
    await logEvent({
        client,
        guildId: guild.id,
        eventType: EVENT_TYPES.MODERATION_KICK || 'memberKick',
        data: {
            description: `${targetMember.user.tag} kicked via dashboard by ${submitted.user.tag}`,
            userId: targetId,
            channelId: submitted.channelId,
            fields: [
                { name: 'Target', value: `${targetMember.user.tag} (\`${targetId}\`)`, inline: true },
                { name: 'Moderator', value: submitted.user.tag, inline: true },
                { name: 'Reason', value: reason, inline: false },
            ],
        },
    }).catch(() => {});

    await submitted.editReply({ embeds: [successEmbed('Kick Berhasil', `✅ **${targetMember.user.tag}** telah di-kick.`)] });
    await refreshDashboard(rootInteraction, guild, `Kick **${targetMember.user.tag}** (${reason})`);
}

async function handleDmModal(btnInteraction, rootInteraction, guild, client) {
    const modal = new ModalBuilder()
        .setCustomId('mod_modal_dm')
        .setTitle('Kirim DM ke User')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('target_id')
                    .setLabel('Target User ID')
                    .setStyle(TextInputStyle.Short)
                    .setPlaceholder('Contoh: 123456789012345678')
                    .setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('message_text')
                    .setLabel('Isi Pesan DM')
                    .setStyle(TextInputStyle.Paragraph)
                    .setPlaceholder('Tulis pesan untuk dikirim ke DM user...')
                    .setMaxLength(1500)
                    .setRequired(true)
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
        return submitted.editReply({ embeds: [errorEmbed('ID Tidak Valid', 'Masukkan User ID Discord yang valid.')] });
    }

    const targetUser = await client.users.fetch(targetId).catch(() => null);
    if (!targetUser) {
        return submitted.editReply({ embeds: [errorEmbed('User Tidak Ditemukan', 'User Discord tidak ditemukan.')] });
    }

    try {
        await targetUser.send({
            embeds: [
                new EmbedBuilder()
                    .setTitle(`✉️ Pesan dari Staff ${guild.name}`)
                    .setDescription(messageText)
                    .setColor(getColor('info') || '#3498db')
                    .setTimestamp()
            ]
        });
    } catch {
        return submitted.editReply({
            embeds: [errorEmbed('DM Gagal Terkirim', `Tidak bisa mengirim DM ke **${targetUser.tag}** (DM mungkin ditutup atau bot diblokir).`)]
        });
    }

    logger.info(`ModDash DM: to ${targetUser.tag} (${targetId}) by ${submitted.user.tag} in ${guild.id}`);
    await submitted.editReply({ embeds: [successEmbed('DM Terkirim', `✅ Pesan DM berhasil dikirim ke **${targetUser.tag}**.`)] });
    await refreshDashboard(rootInteraction, guild, `DM ke **${targetUser.tag}**`);
}

async function handlePurgeModal(btnInteraction, rootInteraction, guild, client) {
    const modal = new ModalBuilder()
        .setCustomId('mod_modal_purge')
        .setTitle('Purge Pesan Channel')
        .addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('amount')
                    .setLabel('Jumlah Pesan (1 - 100)')
                    .setStyle(TextInputStyle.Short)
                    .setValue('10')
                    .setMaxLength(3)
                    .setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('filter_user_id')
                    .setLabel('Filter User ID Tertentu (Opsional)')
                    .setStyle(TextInputStyle.Short)
                    .setPlaceholder('Kosongkan untuk hapus semua pesan terbaru')
                    .setRequired(false)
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
    if (!channel || !channel.bulkDelete || !channel.messages) {
        return submitted.editReply({ embeds: [errorEmbed('Channel Tidak Didukung', 'Purge hanya bisa dijalankan di text channel server.')] });
    }

    const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
    if (!me?.permissions.has(PermissionFlagsBits.ManageMessages) || !channel.permissionsFor(me)?.has(PermissionFlagsBits.ManageMessages)) {
        return submitted.editReply({ embeds: [errorEmbed('Izin Kurang', 'Bot tidak memiliki izin **Manage Messages** di channel ini.')] });
    }

    const amount = parseInt(submitted.fields.getTextInputValue('amount').trim(), 10);
    const filterUserId = submitted.fields.getTextInputValue('filter_user_id').trim();

    if (!Number.isFinite(amount) || amount < 1 || amount > 100) {
        return submitted.editReply({ embeds: [errorEmbed('Jumlah Tidak Valid', 'Masukkan angka antara **1** sampai **100**.')] });
    }
    if (filterUserId && !/^\d{15,22}$/.test(filterUserId)) {
        return submitted.editReply({ embeds: [errorEmbed('Filter ID Tidak Valid', 'Filter User ID harus berupa angka ID Discord yang valid.')] });
    }

    const fetched = await channel.messages.fetch({ limit: amount });
    const filtered = filterUserId
        ? fetched.filter(msg => msg.author?.id === filterUserId)
        : fetched;

    const deleted = await channel.bulkDelete(filtered, true);
    const deletedCount = deleted.size;

    logger.info(`ModDash PURGE: ${deletedCount} messages in #${channel.name} (${channel.id}) by ${submitted.user.tag}`);
    await logEvent({
        client,
        guildId: guild.id,
        eventType: EVENT_TYPES.MODERATION_PURGE || 'messageBulkDelete',
        data: {
            description: `${deletedCount} messages purged in #${channel.name} by ${submitted.user.tag}`,
            userId: submitted.user.id,
            channelId: channel.id,
            fields: [
                { name: 'Channel', value: `<#${channel.id}>`, inline: true },
                { name: 'Deleted', value: `${deletedCount} pesan`, inline: true },
                { name: 'Moderator', value: submitted.user.tag, inline: true },
            ],
        },
    }).catch(() => {});

    await submitted.editReply({
        embeds: [successEmbed('Purge Selesai', `✅ Menghapus **${deletedCount}** pesan di <#${channel.id}>.`)]
    });
    await refreshDashboard(rootInteraction, guild, `Purge **${deletedCount}** pesan di <#${channel.id}>`);
}

export default {
    data: new SlashCommandBuilder()
        .setName('moddash')
        .setDescription('Open interactive moderation dashboard (Ban, Kick, DM, Purge)')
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
            buttonMatcher: (customId) =>
                customId === `mod_btn_ban_${guild.id}` ||
                customId === `mod_btn_kick_${guild.id}` ||
                customId === `mod_btn_dm_${guild.id}` ||
                customId === `mod_btn_purge_${guild.id}`,
            onButton: async (btnInteraction) => {
                if (btnInteraction.customId === `mod_btn_ban_${guild.id}`) {
                    await handleBanModal(btnInteraction, interaction, guild, client);
                } else if (btnInteraction.customId === `mod_btn_kick_${guild.id}`) {
                    await handleKickModal(btnInteraction, interaction, guild, client);
                } else if (btnInteraction.customId === `mod_btn_dm_${guild.id}`) {
                    await handleDmModal(btnInteraction, interaction, guild, client);
                } else if (btnInteraction.customId === `mod_btn_purge_${guild.id}`) {
                    await handlePurgeModal(btnInteraction, interaction, guild, client);
                }
            },
        });
    },
};
