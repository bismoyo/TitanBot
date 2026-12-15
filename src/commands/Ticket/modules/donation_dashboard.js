import {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    MessageFlags,
} from 'discord.js';
import { successEmbed } from '../../../utils/embeds.js';

export const DONATION_DASH_DEFAULTS = {
    panelTitle: '👑 DONATION CENTER',
    panelSubtitle: 'Dukungan Resmi & Paket Donasi Komunitas',
    panelColor: '#2b2d31',
    accentColor: '#6d5dfc',
    invoiceDurationMinutes: 15,
    bannerUrl: '',
    qrisUrl: '',
    panelChannelId: null,
    ticketCategoryId: null,
    staffRoleId: null,
};

export function getDonationConfigKey(guildId) {
    return `donation_ticket_cfg:${guildId}`;
}

export async function getDonationConfig(client, guildId) {
    const saved = (await client.db?.get?.(getDonationConfigKey(guildId)).catch(() => null)) || {};
    return {
        ...DONATION_DASH_DEFAULTS,
        ...saved,
        invoiceDurationMinutes: Number(saved.invoiceDurationMinutes) || DONATION_DASH_DEFAULTS.invoiceDurationMinutes,
    };
}

export function buildDonationDashboardPayload(guild, cfg) {
    const embed = new EmbedBuilder()
        .setTitle('🛠️ Donation Dashboard')
        .setDescription(
            `Pengaturan sistem donasi untuk **${guild.name}**.\n\n` +
            `• **Judul Panel:** ${cfg.panelTitle}\n` +
            `• **Subjudul:** ${cfg.panelSubtitle}\n` +
            `• **Channel Panel:** ${cfg.panelChannelId ? `<#${cfg.panelChannelId}>` : 'Belum diatur'}\n` +
            `• **Kategori Tiket:** ${cfg.ticketCategoryId ? `<#${cfg.ticketCategoryId}>` : 'Root server'}\n` +
            `• **Staff Role:** ${cfg.staffRoleId ? `<@&${cfg.staffRoleId}>` : 'Tidak diatur'}\n` +
            `• **Banner URL:** ${cfg.bannerUrl ? 'Tersimpan' : 'Kosong'}\n` +
            `• **QRIS URL:** ${cfg.qrisUrl ? 'Tersimpan' : 'Kosong'}\n` +
            `• **Durasi Invoice:** ${cfg.invoiceDurationMinutes} menit`
        )
        .setColor(DONATION_DASH_DEFAULTS.accentColor)
        .setFooter({ text: `${guild.name} • Donation Dashboard` })
        .setTimestamp();

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`dondash_edit_${guild.id}`)
            .setLabel('Edit Pengaturan')
            .setEmoji('✏️')
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId(`dondash_refresh_${guild.id}`)
            .setLabel('Refresh')
            .setEmoji('🔄')
            .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId(`dondash_reset_${guild.id}`)
            .setLabel('Reset')
            .setEmoji('♻️')
            .setStyle(ButtonStyle.Danger),
    );

    return { embeds: [embed], components: [row] };
}

export async function handleDonationDashboardButton(interaction, client) {
    if (!interaction?.inGuild?.() || !interaction.guild || !interaction.isButton()) return false;
    const guild = interaction.guild;
    const id = interaction.customId;

    if (id === `dondash_edit_${guild.id}`) {
        const cfg = await getDonationConfig(client, guild.id);
        const modalId = `dondash_modal_${guild.id}_${Date.now()}`;

        const modal = new ModalBuilder()
            .setCustomId(modalId)
            .setTitle('Edit Pengaturan Donasi')
            .addComponents(
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('panel_title')
                        .setLabel('JUDUL PANEL UTAMA')
                        .setStyle(TextInputStyle.Short)
                        .setValue(cfg.panelTitle)
                        .setRequired(true)
                ),
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('panel_subtitle')
                        .setLabel('SUBJUDUL PANEL UTAMA')
                        .setStyle(TextInputStyle.Short)
                        .setValue(cfg.panelSubtitle)
                        .setRequired(true)
                ),
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('banner_url')
                        .setLabel('BANNER URL (OPSIONAL)')
                        .setStyle(TextInputStyle.Short)
                        .setValue(cfg.bannerUrl || '')
                        .setRequired(false)
                ),
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('qris_url')
                        .setLabel('QRIS URL (OPSIONAL)')
                        .setStyle(TextInputStyle.Short)
                        .setValue(cfg.qrisUrl || '')
                        .setRequired(false)
                ),
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('invoice_mins')
                        .setLabel('DURASI INVOICE (MENIT)')
                        .setStyle(TextInputStyle.Short)
                        .setValue(String(cfg.invoiceDurationMinutes || 15))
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

        const mins = parseInt(submitted.fields.getTextInputValue('invoice_mins').trim(), 10);
        const updatedCfg = {
            ...cfg,
            panelTitle: submitted.fields.getTextInputValue('panel_title').trim() || DONATION_DASH_DEFAULTS.panelTitle,
            panelSubtitle: submitted.fields.getTextInputValue('panel_subtitle').trim() || DONATION_DASH_DEFAULTS.panelSubtitle,
            bannerUrl: submitted.fields.getTextInputValue('banner_url').trim(),
            qrisUrl: submitted.fields.getTextInputValue('qris_url').trim(),
            invoiceDurationMinutes: Number.isFinite(mins) && mins > 0 ? Math.min(1440, mins) : 15,
        };

        await client.db?.set?.(getDonationConfigKey(guild.id), updatedCfg).catch(() => {});
        await submitted.editReply({
            embeds: [successEmbed('Tersimpan', 'Konfigurasi donasi berhasil diperbarui.')],
        });
        await interaction.editReply(buildDonationDashboardPayload(guild, updatedCfg)).catch(() => {});
        return true;
    }

    if (id === `dondash_refresh_${guild.id}`) {
        const cfg = await getDonationConfig(client, guild.id);
        await interaction.update(buildDonationDashboardPayload(guild, cfg));
        return true;
    }

    if (id === `dondash_reset_${guild.id}`) {
        const currentCfg = await getDonationConfig(client, guild.id);
        const resetCfg = {
            ...DONATION_DASH_DEFAULTS,
            panelChannelId: currentCfg.panelChannelId || null,
        };
        await client.db?.set?.(getDonationConfigKey(guild.id), resetCfg).catch(() => {});
        await interaction.update(buildDonationDashboardPayload(guild, resetCfg));
        return true;
    }

    return false;
}
