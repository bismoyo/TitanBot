import { PermissionFlagsBits } from 'discord.js';
import { getGuildConfig } from '../../services/config/guildConfig.js';
import { getDonationTicketData } from '../database.js';

export async function getDonationPermissionContext({ client, interaction }) {
  const guildId = interaction.guildId;
  const channelId = interaction.channelId;

  const [config, ticketData] = await Promise.all([
    getGuildConfig(client, guildId),
    getDonationTicketData(guildId, channelId)
  ]);

  const hasManageChannels = interaction.member.permissions.has(PermissionFlagsBits.ManageChannels);
  const staffRoleId = config.donationStaffRoleId || null;
  const hasDonationStaffRole = Boolean(staffRoleId && interaction.member.roles?.cache?.has(staffRoleId));
  const isTicketCreator = Boolean(
    ticketData?.userId && String(ticketData.userId) === String(interaction.user.id),
  );

  return {
    config,
    ticketData,
    hasManageChannels,
    hasDonationStaffRole,
    isTicketCreator,
    canManageTicket: hasManageChannels || hasDonationStaffRole,
    canCloseTicket: hasManageChannels || hasDonationStaffRole || isTicketCreator,
  };
}
