import {
    SlashCommandBuilder,
    PermissionFlagsBits,
    ChannelType,
    MessageFlags,
} from 'discord.js';
import { successEmbed, errorEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

function parseTargetChannelIds(rawText, fallbackChannelId) {
    const ids = [];
    const seen = new Set();

    const addId = (id) => {
        const clean = String(id || '').trim();
        if (/^\d{15,22}$/.test(clean) && !seen.has(clean)) {
            seen.add(clean);
            ids.push(clean);
        }
    };

    if (typeof rawText === 'string' && rawText.trim()) {
        const mentionMatches = rawText.matchAll(/<#(\d{15,22})>/g);
        for (const match of mentionMatches) {
            addId(match[1]);
        }

        const tokenMatches = rawText.matchAll(/(?:^|[\s,;|\n]+)(\d{15,22})(?=$|[\s,;|\n]+)/g);
        for (const match of tokenMatches) {
            addId(match[1]);
        }
    }

    if (ids.length === 0 && fallbackChannelId) {
        addId(fallbackChannelId);
    }

    return ids;
}

function isSendableGuildChannel(channel, guildId) {
    if (!channel || channel.guildId !== guildId) return false;
    if (channel.isThread?.()) return false;
    return (
        channel.type === ChannelType.GuildText ||
        channel.type === ChannelType.GuildAnnouncement
    );
}

export default {
    data: new SlashCommandBuilder()
        .setName('say')
        .setDescription('Kirim pesan atas nama bot ke satu atau beberapa channel')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
        .addStringOption(option =>
            option
                .setName('pesan')
                .setDescription('Isi pesan yang ingin dikirim oleh bot')
                .setRequired(true)
                .setMaxLength(2000)
        )
        .addStringOption(option =>
            option
                .setName('channels')
                .setDescription('Daftar #channel atau Channel ID (pisahkan spasi/koma). Kosongkan untuk channel ini')
                .setRequired(false)
        )
        .addChannelOption(option =>
            option
                .setName('channel_tambahan')
                .setDescription('Opsional: pilih satu channel tambahan')
                .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
                .setRequired(false)
        ),

    async execute(interaction) {
        const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
        if (!deferSuccess) return;

        if (!interaction.inGuild() || !interaction.guild) {
            return InteractionHelper.safeEditReply(interaction, {
                embeds: [errorEmbed('Server Only', 'Perintah `/say` hanya bisa digunakan di dalam server.')],
            });
        }

        const guild = interaction.guild;
        const messageText = interaction.options.getString('pesan', true).trim();
        const rawChannels = interaction.options.getString('channels') || '';
        const extraChannel = interaction.options.getChannel('channel_tambahan');

        if (!messageText) {
            return InteractionHelper.safeEditReply(interaction, {
                embeds: [errorEmbed('Pesan Kosong', 'Isi pesan tidak boleh kosong.')],
            });
        }

        const channelIds = parseTargetChannelIds(rawChannels, extraChannel ? null : interaction.channelId);
        if (extraChannel?.id && !channelIds.includes(extraChannel.id)) {
            channelIds.push(extraChannel.id);
        }

        const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
        if (!me) {
            return InteractionHelper.safeEditReply(interaction, {
                embeds: [errorEmbed('Bot Error', 'Tidak dapat memuat data member bot di server ini.')],
            });
        }

        const sentChannels = [];
        const failedChannels = [];

        for (const channelId of channelIds) {
            const channel =
                guild.channels.cache.get(channelId) ||
                await guild.channels.fetch(channelId).catch(() => null);

            if (!isSendableGuildChannel(channel, guild.id)) {
                failedChannels.push(`<#${channelId}> (bukan text/announcement channel valid)`);
                continue;
            }

            const permissions = channel.permissionsFor(me);
            if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
                failedChannels.push(`${channel} (bot kurang izin View Channel / Send Messages)`);
                continue;
            }

            try {
                await channel.send({ content: messageText });
                sentChannels.push(`${channel}`);
            } catch (err) {
                logger.error(`Command /say failed to send to #${channel.name} (${channel.id}):`, err);
                failedChannels.push(`${channel} (${err.message || 'gagal mengirim'})`);
            }
        }

        logger.info(
            `Command /say by ${interaction.user.tag} -> sent: [${channelIds.join(', ')}] (ok: ${sentChannels.length}, fail: ${failedChannels.length})`
        );

        if (sentChannels.length === 0) {
            return InteractionHelper.safeEditReply(interaction, {
                embeds: [
                    errorEmbed(
                        'Gagal Mengirim Pesan',
                        failedChannels.length
                            ? `Pesan gagal dikirim ke semua target:\n• ${failedChannels.join('\n• ')}`
                            : 'Tidak ada channel tujuan yang valid.'
                    ),
                ],
            });
        }

        const summaryLines = [`✅ Terkirim ke: ${sentChannels.join(', ')}`];
        if (failedChannels.length > 0) {
            summaryLines.push(`⚠️ Gagal / Terlewat:\n• ${failedChannels.join('\n• ')}`);
        }

        return InteractionHelper.safeEditReply(interaction, {
            embeds: [successEmbed('Pesan Terkirim', summaryLines.join('\n\n'))],
        });
    },
};
