import {
    SlashCommandBuilder,
    PermissionFlagsBits,
    ChannelType,
    MessageFlags,
} from 'discord.js';
import { errorEmbed } from '../../utils/embeds.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import {
    getDonationConfigKey,
    getDonationConfig,
    buildDonationDashboardPayload,
    handleDonationDashboardButton,
} from './modules/donation_dashboard.js';

export default {
    data: new SlashCommandBuilder()
        .setName('donationdash')
        .setDescription('Buka dashboard pengaturan Donation Ticket secara langsung')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .addChannelOption(option =>
            option
                .setName('channel_panel')
                .setDescription('Atur channel default untuk panel donasi (opsional)')
                .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
                .setRequired(false)
        )
        .addChannelOption(option =>
            option
                .setName('kategori_tiket')
                .setDescription('Atur kategori channel untuk tiket donasi privat (opsional)')
                .addChannelTypes(ChannelType.GuildCategory)
                .setRequired(false)
        )
        .addRoleOption(option =>
            option
                .setName('staff_role')
                .setDescription('Atur role staff/admin untuk tiket donasi (opsional)')
                .setRequired(false)
        ),

    async execute(interaction) {
        const deferred = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
        if (!deferred) return;

        if (!interaction.inGuild() || !interaction.guild) {
            return InteractionHelper.safeEditReply(interaction, {
                embeds: [errorEmbed('Server Only', 'Perintah `/donationdash` hanya bisa digunakan di dalam server.')],
            });
        }

        const guild = interaction.guild;
        const currentCfg = await getDonationConfig(interaction.client, guild.id);
        const panelChannel = interaction.options.getChannel('channel_panel');
        const ticketCategory = interaction.options.getChannel('kategori_tiket');
        const staffRole = interaction.options.getRole('staff_role');

        const nextCfg = {
            ...currentCfg,
            panelChannelId: panelChannel?.id ?? currentCfg.panelChannelId ?? null,
            ticketCategoryId: ticketCategory?.id ?? currentCfg.ticketCategoryId ?? null,
            staffRoleId: staffRole?.id ?? currentCfg.staffRoleId ?? null,
        };

        await interaction.client.db?.set?.(getDonationConfigKey(guild.id), nextCfg).catch(() => {});
        return InteractionHelper.safeEditReply(interaction, buildDonationDashboardPayload(guild, nextCfg));
    },

    async handleInteraction(interaction) {
        if (!interaction?.isButton?.()) return false;
        return handleDonationDashboardButton(interaction, interaction.client);
    },
};
