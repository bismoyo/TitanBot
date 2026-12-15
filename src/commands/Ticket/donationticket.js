import crypto from 'node:crypto';
import {
    SlashCommandBuilder,
    PermissionFlagsBits,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    StringSelectMenuBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    ChannelType,
    MessageFlags,
} from 'discord.js';
import { successEmbed, errorEmbed, infoEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

// ============================================================================
// PUSAT KONFIGURASI CEPAT (SILAKAN EDIT BAGIAN INI SESUAI KEBUTUHAN)
// ============================================================================
const DONATION_CONFIG = {
    panelTitle: '👑 DONATION CENTER',
    panelSubtitle: 'Dukungan Resmi & Paket Donasi Komunitas',
    panelColor: '#2b2d31',
    accentColor: '#6d5dfc',
    invoiceColor: '#e67e22',
    defaultBannerUrl: '', // Isi URL https://... jika ingin banner default
    defaultQrisUrl: '',   // Isi URL https://... jika ingin QRIS default
    invoiceDurationMinutes: 15,

    categories: [
        {
            label: 'Paket Donasi Server',
            value: 'cat_server_pack',
            description: 'Dukungan operasional server, hosting & event komunitas',
            emoji: '💎',
        },
        {
            label: 'In-Game / VIP Reward',
            value: 'cat_vip_reward',
            description: 'Apresiasi donasi dengan benefit role / reward khusus',
            emoji: '👑',
        },
        {
            label: 'Custom / Nominal Bebas',
            value: 'cat_custom_amount',
            description: 'Isi nominal donasi dan catatan sesuai kebutuhan',
            emoji: '🎟️',
        },
    ],

    tiersByCategory: {
        cat_server_pack: [
            {
                label: 'SUPPORTER PACK — Rp 25.000',
                value: 'tier_supporter_25k',
                description: 'Dukungan dasar server • 30 Hari',
                emoji: '🔹',
                priceText: 'Rp 25.000',
                stockText: 'Tersedia',
                benefit: 'Role Supporter + Akses status apresiasi di server',
                warranty: '30 Hari sesuai masa aktif paket',
            },
            {
                label: 'GUARDIAN PACK — Rp 50.000',
                value: 'tier_guardian_50k',
                description: 'Dukungan menengah + prioritas event • 30 Hari',
                emoji: '💠',
                priceText: 'Rp 50.000',
                stockText: 'Tersedia',
                benefit: 'Role Guardian + Priority akses event & voice',
                warranty: '30 Hari sesuai masa aktif paket',
            },
            {
                label: 'CHAMPION PACK — Rp 100.000',
                value: 'tier_champion_100k',
                description: 'Dukungan penuh + badge khusus • 30 Hari',
                emoji: '👑',
                priceText: 'Rp 100.000',
                stockText: 'Tersedia',
                benefit: 'Role Champion + Badge eksklusif + Prioritas support',
                warranty: '30 Hari sesuai masa aktif paket',
            },
        ],
        cat_vip_reward: [
            {
                label: 'VIP BRONZE — Rp 35.000',
                value: 'tier_vip_bronze',
                description: 'Reward apresiasi Bronze • 30 Hari',
                emoji: '🥉',
                priceText: 'Rp 35.000',
                stockText: 'Tersedia',
                benefit: 'Benefit VIP Bronze sesuai ketentuan server',
                warranty: '30 Hari setelah konfirmasi staff',
            },
            {
                label: 'VIP GOLD — Rp 75.000',
                value: 'tier_vip_gold',
                description: 'Reward apresiasi Gold • 30 Hari',
                emoji: '🥇',
                priceText: 'Rp 75.000',
                stockText: 'Tersedia',
                benefit: 'Benefit VIP Gold + jalur konfirmasi cepat',
                warranty: '30 Hari setelah konfirmasi staff',
            },
        ],
        cat_custom_amount: [
            {
                label: 'CUSTOM DONATION (ISI FORMULIR)',
                value: 'tier_custom_form',
                description: 'Tentukan sendiri nominal & catatan donasi',
                emoji: '✍️',
                priceText: 'Menyesuaikan',
                stockText: 'Bebas',
                benefit: 'Nominal & reward disesuaikan melalui formulir donasi',
                warranty: 'Diisi admin setelah konfirmasi selesai',
            },
        ],
    },

    termsLines: [
        '1. Pastikan Nickname/IGN, ID akun, dan catatan yang diisi pada formulir sudah benar.',
        '2. Harap menyetujui Syarat & Ketentuan sebelum melanjutkan pengisian formulir dan konfirmasi.',
        '3. Lampirkan bukti transfer yang jelas di dalam tiket apabila diperlukan verifikasi manual.',
        '4. Donasi yang sudah diproses mengikuti ketentuan benefit dan masa aktif paket yang dipilih.',
        '5. Dilarang melakukan spam tombol atau tindakan yang melanggar aturan server.',
        '6. Masa aktif / benefit dihitung setelah konfirmasi admin atau pembayaran terverifikasi.',
        '7. Proses verifikasi dilakukan sesuai antrean; harap tunggu konfirmasi staff.',
    ],
};
// ============================================================================

function findTierByValue(tierValue) {
    for (const group of Object.values(DONATION_CONFIG.tiersByCategory)) {
        const found = group.find(item => item.value === tierValue);
        if (found) return found;
    }
    return DONATION_CONFIG.tiersByCategory.cat_server_pack[0];
}

function sanitizeChannelSlug(name) {
    const clean = String(name || 'donor')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 16);
    return clean || 'donor';
}

function getTicketStateKey(channelId) {
    return `donation_ticket_state:${channelId}`;
}

function buildPublicPanelPayload(guild, bannerUrl = null) {
    const resolvedBanner = bannerUrl || DONATION_CONFIG.defaultBannerUrl || null;
    const embed = new EmbedBuilder()
        .setTitle(DONATION_CONFIG.panelTitle)
        .setDescription(
            `**${DONATION_CONFIG.panelSubtitle}**\n\n` +
            '🇮🇩 Pilih bahasa untuk membuka menu donasi.\n' +
            '🇬🇧 Choose your language to open the donation menu.'
        )
        .setColor(DONATION_CONFIG.panelColor)
        .setFooter({
            text: `${guild.name} • Donation Tickets`,
            iconURL: guild.iconURL({ extension: 'png', size: 128 }) || undefined,
        });

    if (resolvedBanner && /^https?:\/\//i.test(resolvedBanner)) {
        embed.setImage(resolvedBanner);
    }

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`donticket_lang_id_${guild.id}`)
            .setLabel('Indonesia')
            .setEmoji('🇮🇩')
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId(`donticket_lang_en_${guild.id}`)
            .setLabel('English')
            .setEmoji('🇬🇧')
            .setStyle(ButtonStyle.Secondary),
    );

    return { embeds: [embed], components: [row] };
}

function buildInteractiveSelectorPayload(guild, lang = 'id', selectedCategory = 'cat_server_pack', selectedTier = null) {
    const isEn = lang === 'en';
    const tiers = DONATION_CONFIG.tiersByCategory[selectedCategory] || DONATION_CONFIG.tiersByCategory.cat_server_pack;

    const embed = new EmbedBuilder()
        .setTitle('DONATION TICKETS')
        .setDescription(
            isEn
                ? 'Select a category or donation package to open a private ticket. Details, terms, and donation form are shown inside the ticket.\n\n**Page 1/1**'
                : 'Pilih paket atau kategori untuk membuka tiket privat. Detail, syarat, dan formulir donasi ditampilkan di dalam tiket.\n\n**Halaman 1/1**'
        )
        .setColor(DONATION_CONFIG.accentColor)
        .setThumbnail(guild.iconURL({ extension: 'png', size: 256 }) || null)
        .setFooter({ text: `${guild.name} • Private Donation Ticket` });

    const catSelect = new StringSelectMenuBuilder()
        .setCustomId(`donticket_cat_${guild.id}_${lang}`)
        .setPlaceholder(isEn ? '📂 Choose Category' : '📂 Pilih Kategori')
        .addOptions(
            DONATION_CONFIG.categories.map(c => ({
                label: c.label,
                value: c.value,
                description: c.description,
                emoji: c.emoji,
                default: c.value === selectedCategory,
            }))
        );

    const tierSelect = new StringSelectMenuBuilder()
        .setCustomId(`donticket_tier_${guild.id}_${lang}_${selectedCategory}`)
        .setPlaceholder(isEn ? '💎 Choose Donation Tier' : '💎 Pilih Paket Donasi')
        .addOptions(
            tiers.map(item => ({
                label: item.label,
                value: item.value,
                description: item.description,
                emoji: item.emoji,
                default: item.value === selectedTier,
            }))
        );

    const btnRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`donticket_howto_${guild.id}_${lang}`)
            .setLabel(isEn ? 'How to Donate' : 'Cara Donasi')
            .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId(`donticket_help_${guild.id}_${lang}`)
            .setLabel(isEn ? 'Help' : 'Bantuan')
            .setStyle(ButtonStyle.Secondary),
    );

    return {
        embeds: [embed],
        components: [
            new ActionRowBuilder().addComponents(catSelect),
            new ActionRowBuilder().addComponents(tierSelect),
            btnRow,
        ],
    };
}

function buildTicketMainEmbed(guild, state) {
    const tier = findTierByValue(state.tierValue);
    const categoryMeta = DONATION_CONFIG.categories.find(c => c.value === state.categoryValue) || DONATION_CONFIG.categories[0];

    return new EmbedBuilder()
        .setTitle(tier.label)
        .setColor(DONATION_CONFIG.accentColor)
        .setThumbnail(guild.iconURL({ extension: 'png', size: 256 }) || null)
        .addFields(
            { name: 'Kategori', value: categoryMeta.label.toUpperCase(), inline: false },
            { name: 'Harga satuan', value: tier.priceText, inline: true },
            { name: 'Stok saat tiket dibuka', value: tier.stockText, inline: true },
            {
                name: 'Deskripsi Donasi',
                value:
                    `${tier.emoji} **${tier.label}**\n` +
                    `${tier.benefit}\n\n` +
                    'Donasi diproses dan diverifikasi oleh tim admin.\n\n' +
                    '**Cara melakukan donasi:**\n' +
                    '1. Baca dan setujui Syarat & Ketentuan.\n' +
                    '2. Isi formulir dengan Nickname/IGN & metode pembayaran.\n' +
                    '3. Periksa data lalu tekan Konfirmasi Donasi.\n' +
                    '4. Selesaikan pembayaran sesuai invoice dan tunggu konfirmasi admin.',
                inline: false,
            },
            { name: 'Jumlah', value: String(state.quantity || 1), inline: true },
            { name: 'Total', value: state.customAmountText || tier.priceText, inline: true },
            { name: '🛡️ Garansi / Masa Aktif', value: state.warrantyNote || tier.warranty, inline: false },
        )
        .setFooter({ text: `Ticket ${state.ticketUuid} • ${state.status || 'OPEN'}` });
}

function buildTicketMainButtons(state) {
    const row1 = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`donticket_terms_${state.ticketId}`)
            .setLabel('Syarat & Ketentuan')
            .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId(`donticket_open_form_${state.ticketId}`)
            .setLabel('Isi Formulir Donasi')
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId(`donticket_confirm_${state.ticketId}`)
            .setLabel('Konfirmasi Donasi')
            .setStyle(ButtonStyle.Success),
    );

    const row2 = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`donticket_refresh_${state.ticketId}`)
            .setLabel('Perbarui Tiket')
            .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId(`donticket_close_btn_${state.ticketId}`)
            .setLabel('Tutup Tiket')
            .setStyle(ButtonStyle.Danger),
    );

    return [row1, row2];
}

function buildTermsEmbed() {
    return new EmbedBuilder()
        .setTitle('Syarat & Ketentuan')
        .setColor(DONATION_CONFIG.accentColor)
        .addFields({
            name: '📜 SYARAT & KETENTUAN — DONASI',
            value: DONATION_CONFIG.termsLines.join('\n'),
            inline: false,
        });
}

function buildFormSummaryEmbed(userTag, state) {
    return new EmbedBuilder()
        .setTitle('📋 Formulir donasi diterima')
        .setColor('#f1c40f')
        .addFields(
            { name: 'Donatur', value: userTag, inline: false },
            { name: 'Paket', value: findTierByValue(state.tierValue).label, inline: false },
            { name: 'Jumlah', value: String(state.quantity || 1), inline: false },
            { name: 'IGN / IDENTITAS', value: state.ign || '-', inline: false },
            { name: 'METODE & CATATAN', value: `${state.method || '-'}${state.note ? ` • ${state.note}` : ''}`, inline: false },
        )
        .setFooter({ text: `Donation form • ${state.ticketUuid}` });
}

function buildInvoiceEmbed(userTag, state, qrisUrl = null) {
    const tier = findTierByValue(state.tierValue);
    const totalLabel = state.customAmountText || tier.priceText;
    const resolvedQris = qrisUrl || DONATION_CONFIG.defaultQrisUrl || null;
    const expireTime = new Date(
        Date.now() + (DONATION_CONFIG.invoiceDurationMinutes || 15) * 60 * 1000
    ).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });

    const embed = new EmbedBuilder()
        .setTitle('🟠 Menunggu pembayaran')
        .setColor(DONATION_CONFIG.invoiceColor)
        .addFields(
            { name: 'Order ID', value: `DN-${state.ticketUuid}`, inline: false },
            { name: 'Donatur', value: userTag, inline: false },
            { name: 'Paket', value: tier.label, inline: false },
            { name: 'Jumlah', value: String(state.quantity || 1), inline: true },
            { name: 'Harga satuan', value: tier.priceText, inline: true },
            { name: 'Total', value: totalLabel, inline: true },
            { name: 'Metode pembayaran', value: state.method || 'QRIS / Transfer', inline: false },
            { name: 'Kode unik pembayaran', value: `Rp ${state.uniqueCode || 101}`, inline: true },
            { name: 'Total tagihan', value: `${totalLabel} (+kode unik)`, inline: true },
            { name: 'Berlaku sampai', value: `${expireTime} WIB`, inline: false },
            {
                name: 'Pembayaran',
                value: `Status: **${state.paymentStatus || 'PENDING'}**\nLampirkan bukti pembayaran di channel ini jika transfer manual.`,
                inline: false,
            },
        );

    if (resolvedQris && /^https?:\/\//i.test(resolvedQris)) {
        embed.setImage(resolvedQris);
    }

    return embed;
}

function buildInvoiceButtons(ticketId) {
    const row1 = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`donticket_check_pay_${ticketId}`)
            .setLabel('Cek Pembayaran')
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId(`donticket_cancel_inv_${ticketId}`)
            .setLabel('Batalkan Invoice')
            .setStyle(ButtonStyle.Danger),
    );

    const row2 = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`donticket_staff_process_${ticketId}`)
            .setLabel('Admin: PROSES')
            .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId(`donticket_staff_done_${ticketId}`)
            .setLabel('Admin: SELESAI')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(`donticket_refresh_${ticketId}`)
            .setLabel('Perbarui')
            .setStyle(ButtonStyle.Secondary),
    );

    return [row1, row2];
}

export default {
    data: new SlashCommandBuilder()
        .setName('donationticket')
        .setDescription('Kirim & atur panel Donation Ticket interaktif')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .addChannelOption(option =>
            option
                .setName('channel')
                .setDescription('Channel tempat panel Donation Ticket dikirim (default: channel ini)')
                .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
                .setRequired(false)
        )
        .addChannelOption(option =>
            option
                .setName('kategori_tiket')
                .setDescription('Kategori channel Discord tempat tiket donasi privat dibuat')
                .addChannelTypes(ChannelType.GuildCategory)
                .setRequired(false)
        )
        .addRoleOption(option =>
            option
                .setName('staff_role')
                .setDescription('Role staff/admin yang diizinkan melihat & memproses tiket donasi')
                .setRequired(false)
        )
        .addStringOption(option =>
            option
                .setName('banner_url')
                .setDescription('URL gambar banner untuk panel utama (kosongkan untuk pakai config/lama)')
                .setRequired(false)
        )
        .addStringOption(option =>
            option
                .setName('qris_url')
                .setDescription('URL gambar QRIS untuk kartu pembayaran tiket (kosongkan untuk pakai config/lama)')
                .setRequired(false)
        ),

    async execute(interaction) {
        const deferred = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
        if (!deferred) return;

        if (!interaction.inGuild() || !interaction.guild) {
            return InteractionHelper.safeEditReply(interaction, {
                embeds: [errorEmbed('Server Only', 'Perintah ini hanya bisa digunakan di dalam server.')],
            });
        }

        const guild = interaction.guild;
        const targetChannel = interaction.options.getChannel('channel') || interaction.channel;
        const ticketCategory = interaction.options.getChannel('kategori_tiket');
        const staffRole = interaction.options.getRole('staff_role');
        const bannerUrl = interaction.options.getString('banner_url');
        const qrisUrl = interaction.options.getString('qris_url');

        const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
        if (!me?.permissions.has(PermissionFlagsBits.ManageChannels)) {
            return InteractionHelper.safeEditReply(interaction, {
                embeds: [
                    errorEmbed(
                        'Izin Kurang',
                        'Bot membutuhkan izin **Manage Channels** di server untuk membuat channel tiket donasi privat.'
                    ),
                ],
            });
        }

        const dbKey = `donation_ticket_cfg:${guild.id}`;
        const existingCfg = (await interaction.client.db?.get?.(dbKey).catch(() => null)) || {};
        const nextCfg = {
            staffRoleId: staffRole?.id ?? existingCfg.staffRoleId ?? null,
            ticketCategoryId: ticketCategory?.id ?? existingCfg.ticketCategoryId ?? null,
            bannerUrl: bannerUrl ?? existingCfg.bannerUrl ?? null,
            qrisUrl: qrisUrl ?? existingCfg.qrisUrl ?? null,
        };
        await interaction.client.db?.set?.(dbKey, nextCfg).catch(() => {});

        await targetChannel.send(buildPublicPanelPayload(guild, nextCfg.bannerUrl));

        return InteractionHelper.safeEditReply(interaction, {
            embeds: [
                successEmbed(
                    'Panel Donation Ticket Terkirim',
                    `Panel utama telah dikirim ke ${targetChannel}.\n` +
                    `• **Kategori Tiket:** ${nextCfg.ticketCategoryId ? `<#${nextCfg.ticketCategoryId}>` : 'Otomatis di root server'}\n` +
                    `• **Staff Role:** ${nextCfg.staffRoleId ? `<@&${nextCfg.staffRoleId}>` : 'Tidak diatur'}\n` +
                    `• **Banner URL:** ${nextCfg.bannerUrl ? 'Tersimpan' : 'Default'}\n` +
                    `• **QRIS URL:** ${nextCfg.qrisUrl ? 'Tersimpan' : 'Default'}`
                ),
            ],
        });
    },

    async handleInteraction(interaction) {
        if (!interaction.inGuild() || !interaction.guild) return false;
        const guild = interaction.guild;
        const client = interaction.client;
        const dbKey = `donation_ticket_cfg:${guild.id}`;
        const cfg = (await client.db?.get?.(dbKey).catch(() => null)) || {};

        if (interaction.isButton()) {
            const id = interaction.customId;

            if (id === `donticket_lang_id_${guild.id}` || id === `donticket_lang_en_${guild.id}`) {
                const lang = id.startsWith(`donticket_lang_en_`) ? 'en' : 'id';
                await interaction.reply({
                    ...buildInteractiveSelectorPayload(guild, lang, 'cat_server_pack', null),
                    flags: MessageFlags.Ephemeral,
                });
                return true;
            }

            if (id.startsWith(`donticket_howto_${guild.id}_`)) {
                const isEn = id.endsWith('_en');
                await interaction.reply({
                    embeds: [
                        infoEmbed(
                            isEn ? '📖 How to Donate' : '📖 Cara Melakukan Donasi',
                            isEn
                                ? '1. Pick a **Category** and **Donation Tier**.\n2. Fill out the form inside the private ticket.\n3. Confirm & complete payment to receive staff verification.'
                                : '1. Pilih **Kategori** dan **Paket Donasi**.\n2. Isi formulir di dalam tiket privat.\n3. Konfirmasi & selesaikan pembayaran untuk verifikasi admin.'
                        ),
                    ],
                    flags: MessageFlags.Ephemeral,
                });
                return true;
            }

            if (id.startsWith(`donticket_help_${guild.id}_`)) {
                const isEn = id.endsWith('_en');
                await interaction.reply({
                    embeds: [
                        infoEmbed(
                            isEn ? '❓ Donation Help' : '❓ Bantuan Donasi',
                            isEn
                                ? 'If a ticket or payment needs help, open a ticket and tag the staff role.'
                                : 'Jika butuh bantuan terkait paket atau pembayaran, buka tiket dan tunggu respon admin.'
                        ),
                    ],
                    flags: MessageFlags.Ephemeral,
                });
                return true;
            }

            if (id.startsWith('donticket_terms_')) {
                const agreedRow = new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId(`donticket_agree_${interaction.channelId}`)
                        .setLabel('Saya Setuju')
                        .setStyle(ButtonStyle.Success),
                );
                await interaction.reply({
                    embeds: [buildTermsEmbed()],
                    components: [agreedRow],
                    flags: MessageFlags.Ephemeral,
                });
                return true;
            }

            if (id.startsWith('donticket_agree_')) {
                const stateKey = getTicketStateKey(interaction.channelId);
                const state = (await client.db?.get?.(stateKey).catch(() => null)) || {};
                state.agreedTerms = true;
                await client.db?.set?.(stateKey, state).catch(() => {});

                await interaction.reply({
                    content: 'Syarat disetujui. Lanjutkan **Isi Formulir Donasi** pada tiket.',
                    flags: MessageFlags.Ephemeral,
                });
                return true;
            }

            if (id.startsWith('donticket_open_form_')) {
                const modalId = `donticket_form_modal_${interaction.channelId}_${Date.now()}`;
                const modal = new ModalBuilder()
                    .setCustomId(modalId)
                    .setTitle('Formulir Donasi')
                    .addComponents(
                        new ActionRowBuilder().addComponents(
                            new TextInputBuilder()
                                .setCustomId('ign_input')
                                .setLabel('IGN / NICKNAME / ID AKUN')
                                .setStyle(TextInputStyle.Short)
                                .setRequired(true)
                        ),
                        new ActionRowBuilder().addComponents(
                            new TextInputBuilder()
                                .setCustomId('method_input')
                                .setLabel('METODE PEMBAYARAN (QRIS / DANA / BCA)')
                                .setStyle(TextInputStyle.Short)
                                .setRequired(true)
                        ),
                        new ActionRowBuilder().addComponents(
                            new TextInputBuilder()
                                .setCustomId('note_input')
                                .setLabel('NOMINAL CUSTOM / CATATAN (OPSIONAL)')
                                .setStyle(TextInputStyle.Paragraph)
                                .setRequired(false)
                        )
                    );

                await interaction.showModal(modal);
                const submitted = await interaction.awaitModalSubmit({
                    filter: m => m.customId === modalId && m.user.id === interaction.user.id,
                    time: 120_000,
                }).catch(() => null);

                if (!submitted) return true;

                try {
                    await submitted.deferReply({ flags: MessageFlags.Ephemeral });
                } catch (err) {
                    if (err?.code === 10062) return true;
                    throw err;
                }

                const stateKey = getTicketStateKey(interaction.channelId);
                const state = (await client.db?.get?.(stateKey).catch(() => null)) || {};
                state.ign = submitted.fields.getTextInputValue('ign_input').trim();
                state.method = submitted.fields.getTextInputValue('method_input').trim();
                const extraNote = submitted.fields.getTextInputValue('note_input').trim();
                if (extraNote) {
                    state.note = extraNote;
                    if (state.tierValue === 'tier_custom_form') {
                        state.customAmountText = extraNote;
                    }
                }
                await client.db?.set?.(stateKey, state).catch(() => {});

                if (interaction.channel?.send) {
                    await interaction.channel.send({
                        embeds: [buildFormSummaryEmbed(`${interaction.user}`, state)],
                    });
                }

                await submitted.editReply({
                    embeds: [
                        successEmbed(
                            'Formulir Tersimpan',
                            'Formulir disimpan. Periksa data pada tiket lalu tekan **Konfirmasi Donasi**.'
                        ),
                    ],
                });
                return true;
            }

            if (id.startsWith('donticket_confirm_')) {
                const stateKey = getTicketStateKey(interaction.channelId);
                const state = (await client.db?.get?.(stateKey).catch(() => null)) || {};

                if (!state.ign || !state.method) {
                    await interaction.reply({
                        embeds: [
                            errorEmbed(
                                'Formulir Belum Lengkap',
                                'Silakan tekan **Isi Formulir Donasi** terlebih dahulu sebelum menekan **Konfirmasi Donasi**.'
                            ),
                        ],
                        flags: MessageFlags.Ephemeral,
                    });
                    return true;
                }

                state.uniqueCode = Math.floor(100 + Math.random() * 899);
                state.paymentStatus = 'PENDING';
                await client.db?.set?.(stateKey, state).catch(() => {});

                await interaction.channel?.send?.({
                    embeds: [buildInvoiceEmbed(`${interaction.user}`, state, cfg.qrisUrl)],
                    components: buildInvoiceButtons(state.ticketId || interaction.channelId),
                });

                await interaction.reply({
                    embeds: [successEmbed('Invoice Dibuat', 'Kartu **Menunggu pembayaran** telah ditampilkan di tiket.')],
                    flags: MessageFlags.Ephemeral,
                });
                return true;
            }

            if (id.startsWith('donticket_check_pay_')) {
                const stateKey = getTicketStateKey(interaction.channelId);
                const state = (await client.db?.get?.(stateKey).catch(() => null)) || {};
                await interaction.reply({
                    embeds: [
                        infoEmbed(
                            'Status Pembayaran',
                            `Status saat ini: **${state.paymentStatus || 'PENDING'}**.\n` +
                            'Jika sudah transfer, pastikan bukti pembayaran sudah dikirim di tiket dan tunggu konfirmasi admin.'
                        ),
                    ],
                    flags: MessageFlags.Ephemeral,
                });
                return true;
            }

            if (id.startsWith('donticket_cancel_inv_')) {
                const stateKey = getTicketStateKey(interaction.channelId);
                const state = (await client.db?.get?.(stateKey).catch(() => null)) || {};
                state.paymentStatus = 'CANCELLED';
                await client.db?.set?.(stateKey, state).catch(() => {});
                await interaction.reply({
                    embeds: [errorEmbed('Invoice Dibatalkan', 'Status invoice diubah menjadi **CANCELLED**.')],
                    flags: MessageFlags.Ephemeral,
                });
                return true;
            }

            if (id.startsWith('donticket_staff_process_') || id.startsWith('donticket_staff_done_')) {
                const isDone = id.startsWith('donticket_staff_done_');
                const isStaff =
                    interaction.member?.permissions?.has?.(PermissionFlagsBits.ManageChannels) ||
                    (cfg.staffRoleId && interaction.member?.roles?.cache?.has?.(cfg.staffRoleId));

                if (!isStaff) {
                    await interaction.reply({
                        embeds: [errorEmbed('Khusus Admin/Staff', 'Hanya admin/staff yang dapat mengubah status proses tiket.')],
                        flags: MessageFlags.Ephemeral,
                    });
                    return true;
                }

                const stateKey = getTicketStateKey(interaction.channelId);
                const state = (await client.db?.get?.(stateKey).catch(() => null)) || {};
                state.paymentStatus = isDone ? 'SELESAI (PAID)' : 'DIPROSES';
                if (isDone) {
                    state.status = 'COMPLETED';
                    state.warrantyNote = 'Aktif • Dikonfirmasi oleh admin';
                }
                await client.db?.set?.(stateKey, state).catch(() => {});

                await interaction.channel?.send?.({
                    embeds: [
                        successEmbed(
                            isDone ? '✅ Donasi Selesai' : '⏳ Donasi Sedang Diproses',
                            `Status diperbarui oleh ${interaction.user} menjadi **${state.paymentStatus}**.`
                        ),
                    ],
                });

                await interaction.reply({
                    content: `Status diperbarui: **${state.paymentStatus}**.`,
                    flags: MessageFlags.Ephemeral,
                });
                return true;
            }

            if (id.startsWith('donticket_refresh_')) {
                const stateKey = getTicketStateKey(interaction.channelId);
                const state = (await client.db?.get?.(stateKey).catch(() => null)) || {};
                await interaction.reply({
                    embeds: [
                        infoEmbed(
                            'Status Tiket',
                            `• **Status Tiket:** ${state.status || 'OPEN'}\n` +
                            `• **Status Pembayaran:** ${state.paymentStatus || 'PENDING'}\n` +
                            `• **Formulir:** ${state.ign ? 'Sudah diisi' : 'Belum diisi'}`
                        ),
                    ],
                    flags: MessageFlags.Ephemeral,
                });
                return true;
            }

            if (id.startsWith('donticket_close_btn_')) {
                const stateKey = getTicketStateKey(interaction.channelId);
                const state = (await client.db?.get?.(stateKey).catch(() => null)) || {};
                const isOwner = interaction.user.id === state.ownerId;
                const isStaff =
                    interaction.member?.permissions?.has?.(PermissionFlagsBits.ManageChannels) ||
                    (cfg.staffRoleId && interaction.member?.roles?.cache?.has?.(cfg.staffRoleId));

                if (!isOwner && !isStaff) {
                    await interaction.reply({
                        embeds: [errorEmbed('Akses Ditolak', 'Hanya pembuat tiket atau admin/staff yang dapat menutup tiket ini.')],
                        flags: MessageFlags.Ephemeral,
                    });
                    return true;
                }

                await interaction.reply({
                    embeds: [infoEmbed('Menutup Tiket', 'Tiket donasi akan dihapus dalam 3 detik...')],
                });
                setTimeout(() => {
                    interaction.channel?.delete?.(`Closed by ${interaction.user.tag}`).catch(() => {});
                }, 3000);
                return true;
            }
        }

        if (interaction.isStringSelectMenu()) {
            const id = interaction.customId;

            if (id.startsWith(`donticket_cat_${guild.id}_`)) {
                const lang = id.endsWith('_en') ? 'en' : 'id';
                const selectedCategory = interaction.values[0] || 'cat_server_pack';
                await interaction.update(buildInteractiveSelectorPayload(guild, lang, selectedCategory, null));
                return true;
            }

            if (id.startsWith(`donticket_tier_${guild.id}_`)) {
                const parts = id.split('_');
                const lang = parts[parts.length - 2] === 'en' ? 'en' : 'id';
                const selectedCategory = parts.slice(4, -2).join('_') || 'cat_server_pack';
                const selectedTier = interaction.values[0];
                const tier = findTierByValue(selectedTier);

                await interaction.deferReply({ flags: MessageFlags.Ephemeral });

                const code = crypto.randomBytes(2).toString('hex').toUpperCase();
                const ticketUuid = `${code}-${crypto.randomUUID().slice(0, 8)}`;
                const channelName = `donasi-${sanitizeChannelSlug(interaction.user.username)}-${code.toLowerCase()}`;

                const permissionOverwrites = [
                    {
                        id: guild.roles.everyone.id,
                        deny: [PermissionFlagsBits.ViewChannel],
                    },
                    {
                        id: interaction.user.id,
                        allow: [
                            PermissionFlagsBits.ViewChannel,
                            PermissionFlagsBits.SendMessages,
                            PermissionFlagsBits.ReadMessageHistory,
                            PermissionFlagsBits.AttachFiles,
                        ],
                    },
                ];

                if (client.user?.id) {
                    permissionOverwrites.push({
                        id: client.user.id,
                        allow: [
                            PermissionFlagsBits.ViewChannel,
                            PermissionFlagsBits.SendMessages,
                            PermissionFlagsBits.ManageChannels,
                            PermissionFlagsBits.ReadMessageHistory,
                            PermissionFlagsBits.EmbedLinks,
                        ],
                    });
                }

                if (cfg.staffRoleId && /^\d{15,22}$/.test(cfg.staffRoleId)) {
                    permissionOverwrites.push({
                        id: cfg.staffRoleId,
                        allow: [
                            PermissionFlagsBits.ViewChannel,
                            PermissionFlagsBits.SendMessages,
                            PermissionFlagsBits.ReadMessageHistory,
                            PermissionFlagsBits.AttachFiles,
                        ],
                    });
                }

                const createOptions = {
                    name: channelName,
                    type: ChannelType.GuildText,
                    topic: `Donation Ticket ${ticketUuid} | Donor: ${interaction.user.tag} (${interaction.user.id})`,
                    permissionOverwrites,
                    reason: `Donation ticket opened by ${interaction.user.tag}`,
                };

                if (cfg.ticketCategoryId && /^\d{15,22}$/.test(cfg.ticketCategoryId)) {
                    const parentCat = guild.channels.cache.get(cfg.ticketCategoryId) ||
                        await guild.channels.fetch(cfg.ticketCategoryId).catch(() => null);
                    if (parentCat?.type === ChannelType.GuildCategory) {
                        createOptions.parent = parentCat.id;
                    }
                }

                const ticketChannel = await guild.channels.create(createOptions);

                const state = {
                    ticketId: ticketChannel.id,
                    ticketUuid,
                    ownerId: interaction.user.id,
                    categoryValue: selectedCategory,
                    tierValue: selectedTier,
                    quantity: 1,
                    status: 'OPEN',
                    paymentStatus: 'PENDING',
                };
                await client.db?.set?.(getTicketStateKey(ticketChannel.id), state).catch(() => {});

                await ticketChannel.send({
                    embeds: [buildTicketMainEmbed(guild, state)],
                    components: buildTicketMainButtons(state),
                });

                const welcomeGuide = new EmbedBuilder()
                    .setColor(DONATION_CONFIG.accentColor)
                    .setDescription(
                        `${interaction.user}\n` +
                        'Selamat datang! Sebelum donasi Anda diproses:\n' +
                        '1. Baca **Syarat & Ketentuan**, lalu tekan **Saya Setuju**.\n' +
                        '2. Tekan **Isi Formulir Donasi** dan lengkapi data yang diperlukan.\n' +
                        '3. Periksa data dan total, lalu tekan **Konfirmasi Donasi** pada kartu tiket.'
                    );

                const guideRow = new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId(`donticket_terms_${ticketChannel.id}`)
                        .setLabel('Syarat & Ketentuan')
                        .setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder()
                        .setCustomId(`donticket_open_form_${ticketChannel.id}`)
                        .setLabel('Isi Formulir Donasi')
                        .setStyle(ButtonStyle.Primary),
                );

                const staffPing = cfg.staffRoleId && /^\d{15,22}$/.test(cfg.staffRoleId)
                    ? ` <@&${cfg.staffRoleId}>`
                    : '';

                await ticketChannel.send({
                    content: staffPing || undefined,
                    embeds: [welcomeGuide],
                    components: [guideRow],
                });

                logger.info(`Created donation ticket ${ticketChannel.id} (${tier.value}) for ${interaction.user.tag}`);

                await interaction.editReply({
                    embeds: [
                        successEmbed(
                            lang === 'en' ? 'Donation Ticket Opened' : 'Tiket Donasi Dibuka',
                            lang === 'en'
                                ? `Private donation ticket created: ${ticketChannel}`
                                : `Tiket donasi privat berhasil dibuat: ${ticketChannel}`
                        ),
                    ],
                });
                return true;
            }
        }

        return false;
    },
};
