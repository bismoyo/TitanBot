import { ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from 'discord.js';
import { createEmbed, successEmbed } from '../utils/embeds.js';
import {
  createDonationTicket,
  closeDonationTicket,
  claimDonationTicket,
  updateDonationPriority,
  unclaimDonationTicket,
  reopenDonationTicket,
  deleteDonationTicket,
  getUserDonationCount,
} from '../services/donation.js';
import { getGuildConfig } from '../services/config/guildConfig.js';
import { logDonationEvent } from '../utils/ticket/donationLogging.js';
import { logger } from '../utils/logger.js';
import { InteractionHelper } from '../utils/interactionHelper.js';
import { checkRateLimit } from '../utils/rateLimiter.js';
import { replyUserError, ErrorTypes, handleInteractionError, createError } from '../utils/errorHandler.js';
import { getDonationPermissionContext } from '../utils/ticket/donationPermissions.js';
import { PRIORITY_MAP } from '../utils/helpers.js';

async function ensureGuildContext(interaction) {
  if (interaction.inGuild()) return true;
  if (!interaction.replied && !interaction.deferred) {
    await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'This action can only be used in a server.' });
  }
  return false;
}

async function assertDonationPermission(interaction, client, actionLabel, options = {}, timeoutMs = 2500) {
  const { allowTicketCreator = false } = options;

  let context;
  try {
    const contextPromise = getDonationPermissionContext({ client, interaction });
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Timeout')), timeoutMs)
    );
    context = await Promise.race([contextPromise, timeoutPromise]);
  } catch (error) {
    if (error.message === 'Timeout') {
      throw createError('Donation permission timeout', ErrorTypes.RATE_LIMIT, 'The permission check took too long. Please try again.');
    }
    throw createError('Donation permission check failed', ErrorTypes.UNKNOWN, `Failed to check permissions: ${error.message}`);
  }

  if (!context.ticketData) {
    throw createError('Not a donation ticket channel', ErrorTypes.VALIDATION, 'This action can only be used in a valid donation ticket channel.');
  }

  const allowed = allowTicketCreator ? context.canCloseTicket : context.canManageTicket;
  if (!allowed) {
    const permissionMessage = allowTicketCreator
      ? 'You must have **Manage Channels**, the configured **Donation Staff Role**, or be the **ticket creator**.'
      : 'You must have **Manage Channels** or the configured **Donation Staff Role**.';
    throw createError('Donation permission denied', ErrorTypes.PERMISSION, `${permissionMessage}\n\nYou cannot ${actionLabel}.`);
  }

  return context;
}

const createDonationHandler = {
  name: 'create_donation',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const parts = interaction.customId.split(':');
      const mode = parts[1];

      // Langkah 2: User sudah memilih priority -> buka modal detail donasi
      if (mode === 'priority') {
        const selectedPriority = parts[2];

        if (!PRIORITY_MAP[selectedPriority]) {
          await interaction.update({
            content: '❌ Prioritas tidak valid. Silakan klik tombol buat donation ticket lagi.',
            components: [],
          });
          return;
        }

        const info = PRIORITY_MAP[selectedPriority];

        const modal = new ModalBuilder()
          .setCustomId(`create_donation_modal:${selectedPriority}`)
          .setTitle(`Donation Ticket (${info.label || selectedPriority})`.slice(0, 45));

        const reasonInput = new TextInputBuilder()
          .setCustomId('reason')
          .setLabel('Donation details (Package / Amount / IGN)')
          .setStyle(TextInputStyle.Paragraph)
          .setPlaceholder('Example: Package VIP, In-Game Name, Payment Method...')
          .setRequired(true)
          .setMaxLength(1000);

        modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
        await interaction.showModal(modal);
        return;
      }

      // Langkah 1: User klik tombol Create Donation Ticket
      const rateLimitKey = `${interaction.user.id}:create_donation`;
      const allowed = await checkRateLimit(rateLimitKey, 3, 60000);
      if (!allowed) {
        await replyUserError(interaction, { type: ErrorTypes.RATE_LIMIT, message: 'You are creating tickets too quickly. Please wait a minute and try again.' });
        return;
      }

      const config = await getGuildConfig(client, interaction.guildId);
      const maxTicketsPerUser = config.maxDonationsPerUser || 3;
      const currentTicketCount = await getUserDonationCount(interaction.guildId, interaction.user.id);

      if (currentTicketCount >= maxTicketsPerUser) {
        return await replyUserError(interaction, {
          type: ErrorTypes.UNKNOWN,
          message: `You have reached the maximum number of open tickets (${maxTicketsPerUser}).\n\nPlease close your existing tickets before creating a new one.\n\n**Current Tickets:** ${currentTicketCount}/${maxTicketsPerUser}`,
        });
      }

      const priorityRow = new ActionRowBuilder().addComponents(
        Object.entries(PRIORITY_MAP).slice(0, 5).map(([value, info]) => {
          const button = new ButtonBuilder()
            .setCustomId(`create_donation:priority:${value}`)
            .setLabel(info.label || value)
            .setStyle(
              value === 'urgent' ? ButtonStyle.Danger
                : value === 'high' ? ButtonStyle.Primary
                : ButtonStyle.Secondary
            );
          if (info.emoji) {
            try { button.setEmoji(info.emoji); } catch {}
          }
          return button;
        })
      );

      await interaction.reply({
        content: 'Kategori: 💎 **Donation**\n**Pilih tingkat prioritas untuk donation ticket kamu:**',
        components: [priorityRow],
        flags: MessageFlags.Ephemeral,
      });
    } catch (error) {
      logger.error('Error in create donation flow:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Could not open donation ticket creation form.' });
      }
    }
  }
};

const createDonationModalHandler = {
  name: 'create_donation_modal',
  async execute(interaction, client, args) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const parts = interaction.customId.split(':');
      const priority = parts[1] ?? args?.[0] ?? 'none';

      if (!PRIORITY_MAP[priority]) {
        await replyUserError(interaction, { type: ErrorTypes.VALIDATION, message: 'Invalid ticket priority. Please try creating the ticket again.' });
        return;
      }

      if (interaction.isFromMessage?.()) {
        await interaction.deferUpdate();
      } else {
        const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
        if (!deferSuccess) return;
      }

      const reason = interaction.fields.getTextInputValue('reason');
      const config = await getGuildConfig(client, interaction.guildId);
      const categoryId = config.donationCategoryId || null;

      const { channel } = await createDonationTicket(
        interaction.guild,
        interaction.member,
        categoryId,
        reason,
        priority
      );

      if (channel) {
        const staffMention = config.donationStaffRoleId ? ` <@&${config.donationStaffRoleId}>` : '';
        const customAutoMsg = config.ticketAutoMsgDonation?.trim();

        await channel.send({
          content: `Halo ${interaction.user}, terima kasih sudah membuka layanan **Donation Ticket**.${staffMention}`,
          allowedMentions: config.donationStaffRoleId
            ? { roles: [config.donationStaffRoleId], users: [interaction.user.id] }
            : { users: [interaction.user.id] },
        }).catch(() => {});

        await channel.send({
          content: customAutoMsg || 'Mohon tunggu sebentar, staff/admin kami akan segera memproses donasi kamu.',
        }).catch(() => {});
      }

      const info = PRIORITY_MAP[priority];
      await interaction.editReply({
        content: null,
        components: [],
        embeds: [successEmbed(
          'Donation Ticket Created',
          `Your donation ticket has been created in ${channel}!\n**Priority:** ${info.emoji ? `${info.emoji} ` : ''}${info.label || priority}`
        )]
      });
    } catch (error) {
      await handleInteractionError(interaction, error, { type: 'button', handler: 'donation', customId: interaction.customId });
    }
  }
};

const closeDonationHandler = {
  name: 'donation_close',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'close this donation ticket', { allowTicketCreator: true }, 2000);

      const modal = new ModalBuilder()
        .setCustomId('donation_close_modal')
        .setTitle('Close Donation Ticket');

      const reasonInput = new TextInputBuilder()
        .setCustomId('reason')
        .setLabel('Reason for closing (optional)')
        .setStyle(TextInputStyle.Paragraph)
        .setPlaceholder('Add an optional reason for closing this donation ticket...')
        .setRequired(false)
        .setMaxLength(1000);

      modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
      await interaction.showModal(modal);
    } catch (error) {
      logger.error('Error closing donation ticket:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Could not open donation ticket close form.' });
      }
    }
  }
};

const closeDonationModalHandler = {
  name: 'donation_close_modal',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'close this donation ticket', { allowTicketCreator: true }, 2000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      const providedReason = interaction.fields.getTextInputValue('reason')?.trim();
      const reason = providedReason || 'Closed via donation ticket button without a specific reason.';

      await closeDonationTicket(interaction.channel, interaction.user, reason);
      await interaction.editReply({ embeds: [successEmbed('Donation Ticket Closed', 'This donation ticket has been closed.')] });
    } catch (error) {
      logger.error('Error submitting close donation modal:', error);
      await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'An error occurred while closing the donation ticket.' }).catch(() => {});
    }
  }
};

const claimDonationHandler = {
  name: 'donation_claim',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'claim donation tickets', {}, 2000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      await claimDonationTicket(interaction.channel, interaction.user);
      await interaction.editReply({ embeds: [successEmbed('Donation Ticket Claimed', 'You have claimed this donation ticket.')] });
    } catch (error) {
      logger.error('Error claiming donation ticket:', error);
      await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'An error occurred while claiming the donation ticket.' }).catch(() => {});
    }
  }
};

const priorityDonationHandler = {
  name: 'donation_priority',
  async execute(interaction, client, args) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'change donation priority', {}, 2000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      const priority = args?.[0];
      if (!priority) {
        await replyUserError(interaction, { type: ErrorTypes.VALIDATION, message: 'A priority value is required.' });
        return;
      }

      await updateDonationPriority(interaction.channel, priority, interaction.user);
      await interaction.editReply({ embeds: [successEmbed('Priority Updated', `Donation ticket priority set to **${priority.toUpperCase()}**.`)] });
    } catch (error) {
      logger.error('Error updating donation priority:', error);
      await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'An error occurred while updating the priority.' }).catch(() => {});
    }
  }
};

const pinDonationHandler = {
  name: 'donation_pin',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'pin donation tickets', {}, 2000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      const channel = interaction.channel;
      if (!channel.parent) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'This donation ticket is not in a category.' });
        return;
      }

      const hasPinEmoji = channel.name.startsWith('📌');
      if (hasPinEmoji) {
        const newName = channel.name.replace(/^📌\s*/, '');
        await channel.edit({ name: newName, position: 999 });
        await interaction.editReply({
          embeds: [createEmbed({
            title: '📌 Donation Ticket Unpinned',
            description: 'This donation ticket has been unpinned.',
            color: 0x95A5A6
          })],
          flags: MessageFlags.Ephemeral
        });
      } else {
        const pinnedName = `📌 ${channel.name}`;
        await channel.edit({ name: pinnedName, position: 0 });
        await interaction.editReply({
          embeds: [createEmbed({
            title: '📌 Donation Ticket Pinned',
            description: 'This donation ticket has been pinned to the top of the category.',
            color: 0x3498db
          })],
          flags: MessageFlags.Ephemeral
        });
      }

      await logDonationEvent({
        client: interaction.client,
        guildId: interaction.guildId,
        event: {
          type: hasPinEmoji ? 'unpin' : 'pin',
          ticketId: channel.id,
          ticketNumber: channel.name.replace(/[^0-9]/g, ''),
          userId: interaction.user.id,
          executorId: interaction.user.id,
          metadata: { isPinned: !hasPinEmoji }
        }
      });
    } catch (error) {
      logger.error('Error pinning/unpinning donation ticket:', error);
      await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Failed to pin/unpin the donation ticket.' }).catch(() => {});
    }
  }
};

const unclaimDonationHandler = {
  name: 'donation_unclaim',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'unclaim donation tickets', {}, 2000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      await unclaimDonationTicket(interaction.channel, interaction.member);
      await interaction.editReply({ embeds: [successEmbed('Donation Ticket Unclaimed', 'This donation ticket has been unclaimed.')] });
    } catch (error) {
      logger.error('Error unclaiming donation ticket:', error);
      await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'An error occurred while unclaiming the donation ticket.' }).catch(() => {});
    }
  }
};

const reopenDonationHandler = {
  name: 'donation_reopen',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'reopen donation tickets', {}, 2000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      const { openCategoryMoveFailed } = await reopenDonationTicket(interaction.channel, interaction.member);
      let reopenMessage = 'This donation ticket has been reopened.';
      if (openCategoryMoveFailed) {
        reopenMessage += ' Note: Could not move the channel back to the open donations category.';
      }
      await interaction.editReply({ embeds: [successEmbed('Donation Ticket Reopened', reopenMessage)] });
    } catch (error) {
      logger.error('Error reopening donation ticket:', error);
      await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'An error occurred while reopening the donation ticket.' }).catch(() => {});
    }
  }
};

const deleteDonationHandler = {
  name: 'donation_delete',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'delete donation tickets', {}, 2000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      await deleteDonationTicket(interaction.channel, interaction.member);
      await interaction.editReply({ embeds: [successEmbed('Donation Ticket Deleted', 'This donation ticket will be deleted shortly.')] });
    } catch (error) {
      logger.error('Error deleting donation ticket:', error);
      await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'An error occurred while deleting the donation ticket.' }).catch(() => {});
    }
  }
};

export default createDonationHandler;
export {
  createDonationModalHandler,
  closeDonationModalHandler,
  closeDonationHandler,
  claimDonationHandler,
  priorityDonationHandler,
  pinDonationHandler,
  unclaimDonationHandler,
  reopenDonationHandler,
  deleteDonationHandler
};
