import { ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder, ButtonBuilder, ButtonStyle, AttachmentBuilder, MessageFlags } from 'discord.js';
import { createEmbed, successEmbed } from '../utils/embeds.js';
import { createTicket, closeTicket, claimTicket, updateTicketPriority } from '../services/ticket.js';
import { getGuildConfig } from '../services/config/guildConfig.js';
import { logTicketEvent } from '../utils/ticket/ticketLogging.js';
import { logger } from '../utils/logger.js';
import { InteractionHelper } from '../utils/interactionHelper.js';
import { checkRateLimit } from '../utils/rateLimiter.js';
import { replyUserError, ErrorTypes, handleInteractionError, createError } from '../utils/errorHandler.js';
import { getTicketPermissionContext } from '../utils/ticket/ticketPermissions.js';
import { PRIORITY_MAP } from '../utils/helpers.js';

const TICKET_TYPES = {
  donation: { label: 'Donation', emoji: '💎', note: 'Verifikasi pembayaran & pengiriman item/benefit donasi.' },
  bug: { label: 'Bug Reports', emoji: '🐛', note: 'Pengecekan reproduksi bug & langkah perbaikan sistem.' },
  cheat: { label: 'Cheat Reports', emoji: '🚨', note: 'Investigasi laporan pelanggaran & bukti terkait.' },
  support: { label: 'Support', emoji: '🎫', note: 'Penanganan kendala umum oleh tim staf.' },
};

function escapeHtml(text) {
  if (!text) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function getTicketCategoryInfo(channel, customId = '') {
  const raw = `${channel?.name || ''} ${customId}`.toLowerCase();
  if (raw.includes('donation')) return TICKET_TYPES.donation;
  if (raw.includes('bug')) return TICKET_TYPES.bug;
  if (raw.includes('cheat')) return TICKET_TYPES.cheat;
  return TICKET_TYPES.support;
}

function buildTicketNotificationEmbed({ action, channel, actor, categoryInfo, extraText = '' }) {
  const isClaim = action === 'claim';
  const title = isClaim
    ? `${categoryInfo.emoji} Ticket Claimed — ${categoryInfo.label}`
    : `${categoryInfo.emoji} Ticket Closed — ${categoryInfo.label}`;

  const description = isClaim
    ? [
        `Tiket **${categoryInfo.label}** telah di-claim oleh ${actor}.`,
        `**Channel:** ${channel}`,
        `**Keterangan:** ${categoryInfo.note}`,
        extraText ? `**Catatan:** ${extraText}` : null,
      ].filter(Boolean).join('\n')
    : [
        `Tiket **${categoryInfo.label}** telah ditutup oleh ${actor}.`,
        `**Channel:** #${channel?.name || 'ticket'}`,
        `**Keterangan:** ${categoryInfo.note}`,
        extraText ? `**Alasan / Keterangan:** ${extraText}` : null,
      ].filter(Boolean).join('\n');

  return createEmbed({
    title,
    description,
    color: isClaim ? 0x2ecc71 : 0xe74c3c,
  });
}

async function sendTicketOwnerDm(interaction, ticketData, embed) {
  const ownerId = ticketData?.userId || ticketData?.creatorId || ticketData?.ownerId;
  if (!ownerId || ownerId === interaction.user.id) return;

  const targetUser = await interaction.client.users.fetch(ownerId).catch(() => null);
  if (!targetUser) return;

  await targetUser.send({ embeds: [embed] }).catch(() => {
    logger.warn('Could not send ticket DM to user', { userId: ownerId, channelId: interaction.channelId });
  });
}

async function ensureGuildContext(interaction) {
  if (interaction.inGuild()) {
    return true;
  }

  if (!interaction.replied && !interaction.deferred) {
    await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'This action can only be used in a server.' });
  }

  return false;
}

async function assertTicketPermission(interaction, client, actionLabel, options = {}, timeoutMs = 2500) {
  const { allowTicketCreator = false } = options;

  let context;
  try {
    const contextPromise = getTicketPermissionContext({ client, interaction });
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Timeout')), timeoutMs)
    );
    context = await Promise.race([contextPromise, timeoutPromise]);
  } catch (error) {
    if (error.message === 'Timeout') {
      throw createError(
        'Ticket permission timeout',
        ErrorTypes.RATE_LIMIT,
        'The permission check took too long. Please try again.'
      );
    }
    throw createError(
      'Ticket permission check failed',
      ErrorTypes.UNKNOWN,
      `Failed to check permissions: ${error.message}`
    );
  }

  if (!context.ticketData) {
    throw createError(
      'Not a ticket channel',
      ErrorTypes.VALIDATION,
      'This action can only be used in a valid ticket channel.'
    );
  }

  const allowed = allowTicketCreator ? context.canCloseTicket : context.canManageTicket;
  if (!allowed) {
    const permissionMessage = allowTicketCreator
      ? 'You must have **Manage Channels**, the configured **Ticket Staff Role**, or be the **ticket creator**.'
      : 'You must have **Manage Channels** or the configured **Ticket Staff Role**.';
    throw createError(
      'Ticket permission denied',
      ErrorTypes.PERMISSION,
      `${permissionMessage}\n\nYou cannot ${actionLabel}.`
    );
  }

  return context;
}

async function ensureTicketPermission(interaction, client, actionLabel, options = {}) {
  const { allowTicketCreator = false } = options;

  const context = await getTicketPermissionContext({ client, interaction });

  if (!context.ticketData) {
    await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'This action can only be used in a valid ticket channel.' });
    return null;
  }

  const allowed = allowTicketCreator ? context.canCloseTicket : context.canManageTicket;
  if (!allowed) {
    const permissionMessage = allowTicketCreator
      ? 'You must have **Manage Channels**, the configured **Ticket Staff Role**, or be the **ticket creator**.'
      : 'You must have **Manage Channels** or the configured **Ticket Staff Role**.';

    await replyUserError(interaction, { type: ErrorTypes.PERMISSION, message: `${permissionMessage}\n\nYou cannot ${actionLabel}.` });
    return null;
  }

  return context;
}

const createTicketHandler = {
  name: 'create_ticket',
  async execute(interaction, client, args) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const parts = interaction.customId.split(':');
      const mode = parts[1];

      if (mode === 'priority' || (mode && PRIORITY_MAP[mode])) {
        const ticketType = mode === 'priority' ? parts[2] : 'support';
        const selectedPriority = mode === 'priority' ? parts[3] : mode;

        if (!PRIORITY_MAP[selectedPriority]) {
          await interaction.update({
            content: '❌ Invalid priority. Please click the create ticket button again.',
            components: [],
          });
          return;
        }

        const info = PRIORITY_MAP[selectedPriority];
        const typeLabel = TICKET_TYPES[ticketType]?.label || 'Support';

        const modal = new ModalBuilder()
          .setCustomId(`create_ticket_modal:${ticketType}:${selectedPriority}`)
          .setTitle(`${typeLabel} (${info.label || selectedPriority})`.slice(0, 45));

        const reasonInput = new TextInputBuilder()
          .setCustomId('reason')
          .setLabel('Why are you creating this ticket?')
          .setStyle(TextInputStyle.Paragraph)
          .setPlaceholder('Describe your issue...')
          .setRequired(true)
          .setMaxLength(1000);

        modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
        await interaction.showModal(modal);
        return;
      }

      const ticketType = mode === 'type' && TICKET_TYPES[parts[2]] ? parts[2] : 'support';
      const typeInfo = TICKET_TYPES[ticketType];

      const rateLimitKey = `${interaction.user.id}:create_ticket`;
      const allowed = await checkRateLimit(rateLimitKey, 3, 60000);
      if (!allowed) {
        await replyUserError(interaction, { type: ErrorTypes.RATE_LIMIT, message: 'You are creating tickets too quickly. Please wait a minute and try again.' });
        return;
      }

      const config = await getGuildConfig(client, interaction.guildId);
      const maxTicketsPerUser = config.maxTicketsPerUser || 3;

      const { getUserTicketCount } = await import('../services/ticket.js');
      const currentTicketCount = await getUserTicketCount(interaction.guildId, interaction.user.id);

      if (currentTicketCount >= maxTicketsPerUser) {
        return await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: `You have reached the maximum number of open tickets (${maxTicketsPerUser}).\n\nPlease close your existing tickets before creating a new one.\n\n**Current Tickets:** ${currentTicketCount}/${maxTicketsPerUser}` });
      }

      const priorityRow = new ActionRowBuilder().addComponents(
        Object.entries(PRIORITY_MAP).slice(0, 5).map(([value, info]) => {
          const button = new ButtonBuilder()
            .setCustomId(`create_ticket:priority:${ticketType}:${value}`)
            .setLabel(info.label || value)
            .setStyle(
              value === 'urgent' ? ButtonStyle.Danger
                : value === 'high' ? ButtonStyle.Primary
                : ButtonStyle.Secondary
            );
          if (info.emoji) {
            try { button.setEmoji(info.emoji); } catch { /* invalid emoji, skip */ }
          }
          return button;
        })
      );

      const categoryText = typeInfo ? `${typeInfo.emoji} **${typeInfo.label}**` : '**Support**';
      await interaction.reply({
        content: `Category: ${categoryText}\n**Select the priority level for your ticket:**`,
        components: [priorityRow],
        flags: MessageFlags.Ephemeral,
      });
    } catch (error) {
      logger.error('Error in create ticket flow:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Could not open ticket creation form.' });
      }
    }
  }
};

const createTicketModalHandler = {
  name: 'create_ticket_modal',
  async execute(interaction, client, args) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const parts = interaction.customId.split(':');
      const hasType = parts.length >= 3;
      const ticketType = hasType ? parts[1] : 'support';
      const priority = hasType ? parts[2] : (args?.[0] ?? parts[1] ?? 'none');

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
      const categoryId = config.ticketCategoryId || null;

      const { channel } = await createTicket(
        interaction.guild,
        interaction.member,
        categoryId,
        reason,
        priority
      );

      if (channel) {
        const autoMsgByType = {
          donation: config.ticketAutoMsgDonation,
          bug: config.ticketAutoMsgBug,
          cheat: config.ticketAutoMsgCheat,
        };
        const typeLabel = TICKET_TYPES[ticketType]?.label || 'Support';
        const staffMention = config.ticketStaffRoleId ? ` <@&${config.ticketStaffRoleId}>` : '';
        const customAutoMsg = autoMsgByType[ticketType]?.trim();

        await channel.send({
          content: `Hello ${interaction.user}, thank you for using our support ticket service (**${typeLabel}**).${staffMention}`,
          allowedMentions: config.ticketStaffRoleId
            ? { roles: [config.ticketStaffRoleId], users: [interaction.user.id] }
            : { users: [interaction.user.id] },
        }).catch(() => {});

        await channel.send({
          content: customAutoMsg || 'Please wait a moment, our staff will respond to your ticket shortly.',
        }).catch(() => {});
      }

      const info = PRIORITY_MAP[priority];
      await interaction.editReply({
        content: null,
        components: [],
        embeds: [successEmbed(
          'Ticket Created',
          `Your ticket has been created in ${channel}!\n**Category:** ${TICKET_TYPES[ticketType]?.label || 'Support'}\n**Priority:** ${info.emoji ? `${info.emoji} ` : ''}${info.label || priority}`
        )]
      });
    } catch (error) {
      await handleInteractionError(interaction, error, { type: 'button', handler: 'ticket', customId: interaction.customId });
    }
  }
};

const closeTicketHandler = {
  name: 'ticket_close',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      await assertTicketPermission(interaction, client, 'close this ticket', { allowTicketCreator: true }, 2000);

      const modal = new ModalBuilder()
        .setCustomId('ticket_close_modal')
        .setTitle('Close Ticket');

      const reasonInput = new TextInputBuilder()
        .setCustomId('reason')
        .setLabel('Reason for closing (optional)')
        .setStyle(TextInputStyle.Paragraph)
        .setPlaceholder('Add an optional reason for closing this ticket...')
        .setRequired(false)
        .setMaxLength(1000);

      const actionRow = new ActionRowBuilder().addComponents(reasonInput);
      modal.addComponents(actionRow);

      await interaction.showModal(modal);
    } catch (error) {
      logger.error('Error closing ticket:', error);

      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Could not open ticket close form.' });
      }
    }
  }
};

const closeTicketModalHandler = {
  name: 'ticket_close_modal',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const context = await assertTicketPermission(interaction, client, 'close this ticket', { allowTicketCreator: true }, 2000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      const providedReason = interaction.fields.getTextInputValue('reason')?.trim();
      const reason = providedReason || 'Closed via ticket button without a specific reason.';
      const categoryInfo = getTicketCategoryInfo(interaction.channel, interaction.customId);
      const feedbackEmbed = buildTicketNotificationEmbed({
        action: 'close',
        channel: interaction.channel,
        actor: interaction.user,
        categoryInfo,
        extraText: reason,
      });

      await sendTicketOwnerDm(interaction, context.ticketData, feedbackEmbed);
      await closeTicket(interaction.channel, interaction.user, reason);
      await interaction.editReply({ embeds: [feedbackEmbed] });
    } catch (error) {
      logger.error('Error submitting close ticket modal:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'An error occurred while closing the ticket.' });
      } else if (interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'An error occurred while closing the ticket.' });
      }
    }
  }
};

const claimTicketHandler = {
  name: 'ticket_claim',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const context = await assertTicketPermission(interaction, client, 'claim tickets', {}, 2000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      await claimTicket(interaction.channel, interaction.user);

      const categoryInfo = getTicketCategoryInfo(interaction.channel, interaction.customId);
      const feedbackEmbed = buildTicketNotificationEmbed({
        action: 'claim',
        channel: interaction.channel,
        actor: interaction.user,
        categoryInfo,
      });

      await sendTicketOwnerDm(interaction, context.ticketData, feedbackEmbed);
      await interaction.editReply({ embeds: [feedbackEmbed] });
    } catch (error) {
      logger.error('Error claiming ticket:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'An error occurred while claiming the ticket.' });
      } else if (interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'An error occurred while claiming the ticket.' });
      }
    }
  }
};

const priorityTicketHandler = {
  name: 'ticket_priority',
  async execute(interaction, client, args) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      await assertTicketPermission(interaction, client, 'change ticket priority', {}, 2000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      const priority = args?.[0];
      if (!priority) {
        await replyUserError(interaction, { type: ErrorTypes.VALIDATION, message: 'A priority value is required.' });
        return;
      }

      await updateTicketPriority(interaction.channel, priority, interaction.user);
      await interaction.editReply({ embeds: [successEmbed('Priority Updated', `Ticket priority set to **${priority.toUpperCase()}**.`)] });
    } catch (error) {
      logger.error('Error updating ticket priority:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'An error occurred while updating the priority.' });
      } else if (interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'An error occurred while updating the priority.' });
      }
    }
  }
};

const unclaimTicketHandler = {
  name: 'ticket_unclaim',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      await assertTicketPermission(interaction, client, 'unclaim tickets', {}, 2000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      const { unclaimTicket } = await import('../services/ticket.js');
      await unclaimTicket(interaction.channel, interaction.member);
      await interaction.editReply({ embeds: [successEmbed('Ticket Unclaimed', 'This ticket has been unclaimed.')] });
    } catch (error) {
      logger.error('Error unclaiming ticket:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'An error occurred while unclaiming the ticket.' });
      } else if (interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'An error occurred while unclaiming the ticket.' });
      }
    }
  }
};

const reopenTicketHandler = {
  name: 'ticket_reopen',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      await assertTicketPermission(interaction, client, 'reopen tickets', {}, 2000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      const { reopenTicket } = await import('../services/ticket.js');
      const { movedToOpenCategory, openCategoryMoveFailed } = await reopenTicket(interaction.channel, interaction.member);
      let reopenMessage = 'This ticket has been reopened.';
      if (openCategoryMoveFailed) {
        reopenMessage += ' Note: Could not move the channel back to the open tickets category.';
      }
      await interaction.editReply({ embeds: [successEmbed('Ticket Reopened', reopenMessage)] });
    } catch (error) {
      logger.error('Error reopening ticket:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'An error occurred while reopening the ticket.' });
      } else if (interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'An error occurred while reopening the ticket.' });
      }
    }
  }
};

const deleteTicketHandler = {
  name: 'ticket_delete',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      await assertTicketPermission(interaction, client, 'delete tickets', {}, 2000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      const { deleteTicket } = await import('../services/ticket.js');
      await deleteTicket(interaction.channel, interaction.member);
      await interaction.editReply({ embeds: [successEmbed('Ticket Deleted', 'This ticket will be deleted shortly.')] });
    } catch (error) {
      logger.error('Error deleting ticket:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'An error occurred while deleting the ticket.' });
      } else if (interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'An error occurred while deleting the ticket.' });
      }
    }
  }
};

export default createTicketHandler;
export {
  createTicketModalHandler,
  closeTicketModalHandler,
  closeTicketHandler,
  claimTicketHandler,
  priorityTicketHandler,
  unclaimTicketHandler,
  reopenTicketHandler,
  deleteTicketHandler
};
