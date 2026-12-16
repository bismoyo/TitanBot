import {
  ChannelType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
  AttachmentBuilder,
} from 'discord.js';
import { buildStandardLogEmbed, formatLogLine } from '../utils/logging/logEmbeds.js';
import { getGuildConfig } from './config/guildConfig.js';
import {
  getDonationTicketData,
  saveDonationTicketData,
  getOpenDonationCountForUser,
  incrementDonationTicketCounter,
} from '../utils/database.js';
import { logger } from '../utils/logger.js';
import { createEmbed } from '../utils/embeds.js';
import { logDonationEvent } from '../utils/ticket/donationLogging.js';
import { createError, ErrorTypes } from '../utils/errorHandler.js';
import { ensureTypedServiceError, wrapServiceBoundary } from '../utils/serviceErrorBoundary.js';

const TICKET_DELETE_DELAY_MS = 3000;
const TICKET_DELETE_DELAY_SECONDS = Math.floor(TICKET_DELETE_DELAY_MS / 1000);
const DONATION_SERVICE = 'donationService';

function donationUserError(message, userMessage, type = ErrorTypes.VALIDATION, context = {}) {
  throw createError(message, type, userMessage, { service: DONATION_SERVICE, ...context });
}

function requireDonationTicket(ticketData, channel) {
  if (!ticketData) {
    donationUserError(
      'Not a donation ticket channel',
      'This is not a valid donation ticket channel.',
      ErrorTypes.VALIDATION,
      { channelId: channel?.id, guildId: channel?.guild?.id }
    );
  }
  return ticketData;
}

function rethrowDonationError(error, operation, userMessage, context = {}) {
  throw ensureTypedServiceError(error, {
    service: DONATION_SERVICE,
    operation,
    message: `Donation operation failed: ${operation}`,
    userMessage,
    context,
  });
}

function buildDonationControlRow({ claimedBy = null } = {}) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('donation_claim')
      .setLabel(claimedBy ? 'Claimed' : 'Claim')
      .setStyle(claimedBy ? ButtonStyle.Secondary : ButtonStyle.Primary)
      .setEmoji('🙋')
      .setDisabled(!!claimedBy),
    new ButtonBuilder()
      .setCustomId('donation_pin')
      .setLabel('Pin')
      .setStyle(ButtonStyle.Secondary)
      .setEmoji('📌'),
    new ButtonBuilder()
      .setCustomId('donation_close')
      .setLabel('Close')
      .setStyle(ButtonStyle.Danger)
      .setEmoji('🔒'),
  );
}

export const getUserDonationCount = wrapServiceBoundary(async function getUserDonationCount(guildId, userId) {
  return await getOpenDonationCountForUser(guildId, userId);
}, {
  service: DONATION_SERVICE,
  operation: 'getUserDonationCount',
  userMessage: 'Failed to count open donation tickets.',
  context: {},
});

export async function createDonationTicket(guild, member, categoryId, reason = 'No reason provided') {
  try {
    const config = await getGuildConfig(guild.client, guild.id);

    const maxTicketsPerUser = config.maxDonationsPerUser ?? 3;
    const currentTicketCount = await getUserDonationCount(guild.id, member.id);

    if (currentTicketCount >= maxTicketsPerUser) {
      donationUserError(
        `Max open donation tickets reached for ${member.id}`,
        `You have reached the maximum number of open tickets (${maxTicketsPerUser}). Please close your existing tickets before creating a new one.`,
        ErrorTypes.VALIDATION,
        { guildId: guild.id, userId: member.id, operation: 'createDonationTicket' }
      );
    }

    let category = categoryId
      ? guild.channels.cache.get(categoryId)
      : guild.channels.cache.find(c =>
          c.type === ChannelType.GuildCategory &&
          c.name.toLowerCase().includes('donations')
        );

    if (!category && !categoryId) {
      category = await guild.channels.create({
        name: 'Donations',
        type: ChannelType.GuildCategory,
        permissionOverwrites: [
          {
            id: guild.id,
            deny: [PermissionFlagsBits.ViewChannel],
          },
        ],
      });
    }

    const ticketNumber = await incrementDonationTicketCounter(guild.id);
    const channelName = `donation-${ticketNumber}`;

    const channel = await guild.channels.create({
      name: channelName,
      type: ChannelType.GuildText,
      parent: category?.id,
      permissionOverwrites: [
        {
          id: guild.id,
          deny: [PermissionFlagsBits.ViewChannel],
        },
        {
          id: member.id,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.AttachFiles,
            PermissionFlagsBits.ReadMessageHistory,
          ],
        },
        ...(config.donationStaffRoleId ? [{
          id: config.donationStaffRoleId,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.AttachFiles,
            PermissionFlagsBits.ReadMessageHistory,
          ],
        }] : []),
      ],
    });

    const ticketData = {
      id: channel.id,
      type: 'donation',
      userId: member.id,
      guildId: guild.id,
      createdAt: new Date().toISOString(),
      status: 'open',
      claimedBy: null,
      reason,
    };

    await saveDonationTicketData(guild.id, channel.id, ticketData);

    await logDonationEvent({
      client: guild.client,
      guildId: guild.id,
      event: {
        type: 'open',
        ticketId: channel.id,
        ticketNumber: ticketNumber,
        userId: member.id,
        executorId: member.id,
        reason: reason,
        metadata: {
          channelId: channel.id,
          categoryName: category?.name || 'Default'
        }
      }
    });

    return { channel, ticketData };
  } catch (error) {
    rethrowDonationError(error, 'createDonationTicket', 'Failed to create donation ticket. Please try again in a moment.', { guildId: guild?.id, userId: member?.id });
  }
}

export async function closeDonationTicket(channel, closer, reason = 'No reason provided', options = {}) {
  try {
    const ticketData = requireDonationTicket(await getDonationTicketData(channel.guild.id, channel.id), channel);

    const config = await getGuildConfig(channel.client, channel.guild.id);
    const normalizedReason = String(reason || '').toLowerCase();
    const isCancelledOrExpired =
      normalizedReason.includes('cancel') ||
      normalizedReason.includes('expired') ||
      options.sendDm === false;
    const dmOnClose = config.donationDmOnClose !== false && !isCancelledOrExpired;
    const closedCategoryId = config.donationClosedCategoryId || null;
    let movedToClosedCategory = false;

    ticketData.status = 'closed';
    ticketData.closedBy = closer.id;
    ticketData.closedAt = new Date().toISOString();
    ticketData.closeReason = reason;

    await saveDonationTicketData(channel.guild.id, channel.id, ticketData);

    if (closedCategoryId && channel.parentId !== closedCategoryId) {
      const closedCategory = channel.guild.channels.cache.get(closedCategoryId)
        || await channel.guild.channels.fetch(closedCategoryId).catch(() => null);

      if (closedCategory?.type === ChannelType.GuildCategory) {
        try {
          await channel.setParent(closedCategoryId, { lockPermissions: false });
          movedToClosedCategory = true;
        } catch (moveError) {
          logger.warn(`Could not move donation ticket ${channel.id} to closed category ${closedCategoryId}: ${moveError.message}`);
        }
      }
    }

    if (dmOnClose) {
      try {
        const ticketCreator = await channel.client.users.fetch(ticketData.userId).catch(() => null);
        if (ticketCreator) {
          const transcriptNote = options.transcriptRow
            ? '\n\n📄 **Transcript:** Arsip transkrip tiket telah siap. Klik **View Transcript** di bawah untuk melihat atau mengunduh.'
            : '';

          const dmEmbed = createEmbed({
            title: '💎 Your Donation Ticket Has Been Closed',
            description: `Your donation ticket **${channel.name}** has been closed.\n\n**Reason:** ${reason}\n**Closed by:** ${closer.tag}\n**Closed at:** <t:${Math.floor(Date.now() / 1000)}:F>\n\nThank you for your support!${transcriptNote}`,
            color: '#e74c3c',
            footer: { text: `Donation Ticket ID: ${ticketData.id}` }
          });

          await ticketCreator.send({
            embeds: [dmEmbed],
            ...(options.transcriptRow ? { components: [options.transcriptRow] } : {}),
          });

          try {
            const feedbackEmbed = createEmbed({
              title: '⭐ How was your donation experience?',
              description: `We'd love to know how we did with **${channel.name}**.\nSelect a rating below — it only takes a second!`,
              color: '#F1C40F',
              footer: { text: 'Your feedback helps us improve.' },
            });

            const base = `donation_feedback:${channel.guild.id}:${channel.id}`;
            const starsRow = new ActionRowBuilder().addComponents(
              new ButtonBuilder().setCustomId(`${base}:1`).setLabel('⭐ 1').setStyle(ButtonStyle.Secondary),
              new ButtonBuilder().setCustomId(`${base}:2`).setLabel('⭐ 2').setStyle(ButtonStyle.Secondary),
              new ButtonBuilder().setCustomId(`${base}:3`).setLabel('⭐ 3').setStyle(ButtonStyle.Secondary),
              new ButtonBuilder().setCustomId(`${base}:4`).setLabel('⭐ 4').setStyle(ButtonStyle.Secondary),
              new ButtonBuilder().setCustomId(`${base}:5`).setLabel('⭐ 5').setStyle(ButtonStyle.Primary),
            );
            const declineRow = new ActionRowBuilder().addComponents(
              new ButtonBuilder()
                .setCustomId(`donation_feedback_comment:${channel.guild.id}:${channel.id}`)
                .setLabel('✍️ Add Comment')
                .setStyle(ButtonStyle.Secondary),
              new ButtonBuilder()
                .setCustomId(`donation_feedback_decline:${channel.guild.id}:${channel.id}`)
                .setLabel('❌ No thanks')
                .setStyle(ButtonStyle.Secondary),
            );

            await ticketCreator.send({
              embeds: [feedbackEmbed],
              components: [starsRow, declineRow],
            });
          } catch (feedbackError) {
            logger.warn(`Could not send feedback survey to user ${ticketData.userId}: ${feedbackError.message}`);
          }
        }
      } catch (dmError) {
        logger.warn(`Could not send DM to user ${ticketData.userId}: ${dmError.message}`);
      }
    }

    try {
      const user = await channel.guild.members.fetch(ticketData.userId).catch(() => null);
      const targetUser = user?.user || await channel.client.users.fetch(ticketData.userId).catch(() => null);

      if (targetUser) {
        const overwrite = channel.permissionOverwrites.cache.get(ticketData.userId);
        if (overwrite) {
          await overwrite.edit({ ViewChannel: false, SendMessages: false });
        } else {
          await channel.permissionOverwrites.create(targetUser, { ViewChannel: false, SendMessages: false });
        }
      }
    } catch (permError) {
      logger.warn(`Could not update user permissions for closed donation ticket: ${permError.message}`);
    }

    const messages = await channel.messages.fetch();
    const ticketMessage = messages.find(m =>
      m.embeds.length > 0 &&
      m.embeds[0].title?.startsWith('Donation #')
    );

    if (ticketMessage) {
      const embed = ticketMessage.embeds[0];
      const statusField = embed.fields?.find(f => f.name === 'Status');
      if (statusField) statusField.value = '🔴 Closed';

      const updatedEmbed = createEmbed({
        title: embed.title || 'Donation Ticket',
        description: embed.description || 'Donation discussion',
        color: '#e74c3c',
        fields: embed.fields || [],
        footer: embed.footer
      });

      await ticketMessage.edit({ embeds: [updatedEmbed], components: [] });
    }

    const closeEmbed = createEmbed({
      title: 'Donation Ticket Closed',
      description: `This donation ticket has been closed by ${closer}.\n**Reason:** ${reason}${dmOnClose ? '\n\n📩 A DM has been sent to the ticket creator.' : ''}`,
      color: '#e74c3c',
      footer: { text: `Donation Ticket ID: ${ticketData.id}` }
    });

    const controlRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('donation_reopen')
        .setLabel('Reopen Ticket')
        .setStyle(ButtonStyle.Success)
        .setEmoji('🔓'),
      new ButtonBuilder()
        .setCustomId('donation_delete')
        .setLabel('Delete Ticket')
        .setStyle(ButtonStyle.Danger)
        .setEmoji('🗑️')
    );

    await channel.send({ embeds: [closeEmbed], components: [controlRow] });

    await logDonationEvent({
      client: channel.client,
      guildId: channel.guild.id,
      event: {
        type: 'close',
        ticketId: channel.id,
        ticketNumber: ticketData.id,
        userId: ticketData.userId,
        executorId: closer.id,
        reason: reason,
        metadata: {
          dmSent: dmOnClose,
          closedAt: ticketData.closedAt,
          movedToClosedCategory
        }
      }
    });

    return ticketData;
  } catch (error) {
    rethrowDonationError(error, 'closeDonationTicket', 'Failed to close donation ticket. Please try again in a moment.', { guildId: channel?.guild?.id, channelId: channel?.id, closerId: closer?.id });
  }
}

export async function claimDonationTicket(channel, claimer) {
  try {
    const ticketData = requireDonationTicket(await getDonationTicketData(channel.guild.id, channel.id), channel);

    if (ticketData.claimedBy) {
      donationUserError(
        'Donation ticket already claimed',
        `This donation ticket is already claimed by <@${ticketData.claimedBy}>`,
        ErrorTypes.VALIDATION,
        { channelId: channel.id, claimedBy: ticketData.claimedBy, operation: 'claimDonationTicket' }
      );
    }

    ticketData.claimedBy = claimer.id;
    ticketData.claimedAt = new Date().toISOString();

    await saveDonationTicketData(channel.guild.id, channel.id, ticketData);

    const messages = await channel.messages.fetch();
    const ticketMessage = messages.find(m =>
      m.embeds.length > 0 &&
      m.embeds[0].title?.startsWith('Donation #')
    );

    if (ticketMessage) {
      const embed = ticketMessage.embeds[0];
      const claimedField = embed.fields?.find(f => f.name === 'Claimed By');
      if (claimedField) claimedField.value = claimer.toString();

      const row = buildDonationControlRow({ claimedBy: claimer.id });
      await ticketMessage.edit({ embeds: [embed], components: [row] });
    }

    const claimEmbed = createEmbed({
      title: 'Donation Ticket Claimed',
      description: `🎉 ${claimer} has claimed this donation ticket!`,
      color: '#2ecc71'
    });

    const unclaimRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('donation_unclaim')
        .setLabel('Unclaim')
        .setStyle(ButtonStyle.Secondary)
        .setEmoji('🔓')
    );

    const claimStatusMessage = messages.find(m =>
      m.embeds.length > 0 &&
      (m.embeds[0].title === 'Donation Ticket Claimed' || m.embeds[0].title === 'Donation Ticket Unclaimed')
    );

    if (claimStatusMessage) {
      await claimStatusMessage.edit({ embeds: [claimEmbed], components: [unclaimRow] });
    } else {
      await channel.send({ embeds: [claimEmbed], components: [unclaimRow] });
    }

    await logDonationEvent({
      client: channel.client,
      guildId: channel.guild.id,
      event: {
        type: 'claim',
        ticketId: channel.id,
        ticketNumber: ticketData.id,
        userId: ticketData.userId,
        executorId: claimer.id,
        metadata: { claimedAt: ticketData.claimedAt }
      }
    });

    return ticketData;
  } catch (error) {
    rethrowDonationError(error, 'claimDonationTicket', 'Failed to claim donation ticket. Please try again in a moment.', { guildId: channel?.guild?.id, channelId: channel?.id, claimerId: claimer?.id });
  }
}

export async function reopenDonationTicket(channel, reopener) {
  try {
    const ticketData = requireDonationTicket(await getDonationTicketData(channel.guild.id, channel.id), channel);

    if (ticketData.status !== 'closed') {
      donationUserError(
        'Donation ticket not closed',
        'This donation ticket is not currently closed.',
        ErrorTypes.VALIDATION,
        { channelId: channel.id, operation: 'reopenDonationTicket' }
      );
    }

    const config = await getGuildConfig(channel.client, channel.guild.id);
    const openCategoryId = config.donationCategoryId || null;
    let movedToOpenCategory = false;
    let openCategoryMoveFailed = false;

    ticketData.status = 'open';
    ticketData.closedBy = null;
    ticketData.closedAt = null;
    ticketData.closeReason = null;

    await saveDonationTicketData(channel.guild.id, channel.id, ticketData);

    if (openCategoryId && channel.parentId !== openCategoryId) {
      const openCategory = channel.guild.channels.cache.get(openCategoryId)
        || await channel.guild.channels.fetch(openCategoryId).catch(() => null);

      if (openCategory?.type === ChannelType.GuildCategory) {
        try {
          await channel.setParent(openCategoryId, { lockPermissions: false });
          movedToOpenCategory = true;
        } catch (moveError) {
          openCategoryMoveFailed = true;
        }
      } else {
        openCategoryMoveFailed = true;
      }
    }

    try {
      const user = await channel.guild.members.fetch(ticketData.userId).catch(() => null);
      if (user) {
        await channel.permissionOverwrites.create(user, {
          ViewChannel: true,
          SendMessages: true,
          ReadMessageHistory: true,
          AttachFiles: true
        });
      }
    } catch (error) {
      logger.warn(`Could not restore access for user ${ticketData.userId}:`, error.message);
    }

    const messages = await channel.messages.fetch();
    const ticketMessage = messages.find(m =>
      m.embeds.length > 0 &&
      m.embeds[0].title?.startsWith('Donation #')
    );

    if (ticketMessage) {
      const embed = ticketMessage.embeds[0];
      const statusField = embed.fields?.find(f => f.name === 'Status');
      if (statusField) statusField.value = '🟢 Open';

      const row = buildDonationControlRow({ claimedBy: ticketData.claimedBy });
      await ticketMessage.edit({ embeds: [embed], components: [row] });
    }

    const reopenEmbed = createEmbed({
      title: 'Donation Ticket Reopened',
      description: `🔓 ${reopener} has reopened this donation ticket!`,
      color: '#2ecc71'
    });

    const closeStatusMessage = messages.find(m =>
      m.embeds.length > 0 &&
      m.embeds[0].title === 'Donation Ticket Closed' &&
      m.components.length > 0 &&
      m.components[0].components.some(c => c.customId === 'donation_reopen')
    );

    if (closeStatusMessage) {
      await closeStatusMessage.edit({ embeds: [reopenEmbed], components: [] });
    } else {
      await channel.send({ embeds: [reopenEmbed] });
    }

    return { ticketData, movedToOpenCategory, openCategoryMoveFailed };
  } catch (error) {
    rethrowDonationError(error, 'reopenDonationTicket', 'Failed to reopen donation ticket. Please try again in a moment.', { guildId: channel?.guild?.id, channelId: channel?.id, reopenerId: reopener?.id });
  }
}

async function generateTranscript(channel) {
  try {
    const messages = [];
    let before = undefined;
    let batch;
    do {
      batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
      if (batch.size === 0) break;
      messages.push(...batch.values());
      before = batch.last()?.id;
    } while (batch.size === 100);

    messages.sort((a, b) => a.createdTimestamp - b.createdTimestamp);

    const escape = (str) =>
      String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    const rows = messages.map((msg) => {
      const ts = new Date(msg.createdTimestamp).toISOString().replace('T', ' ').slice(0, 19);
      const author = escape(msg.author?.tag ?? msg.author?.username ?? 'Unknown');
      const content = escape(msg.content || (msg.embeds.length ? '[embed]' : '[attachment]'));
      return `<tr><td class="ts">${ts}</td><td class="author">${author}</td><td class="msg">${content}</td></tr>`;
    }).join('\n');

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Donation Transcript – #${escape(channel.name)}</title>
<style>
body{font-family:sans-serif;background:#36393f;color:#dcddde;margin:0;padding:16px}
h1{color:#fff;font-size:1.2rem;margin-bottom:8px}
table{width:100%;border-collapse:collapse;font-size:0.85rem}
th{background:#2f3136;color:#8e9297;padding:6px 8px;text-align:left;border-bottom:2px solid #202225}
td{padding:4px 8px;border-bottom:1px solid #40444b;vertical-align:top}
.ts{color:#72767d;white-space:nowrap;width:160px}
.author{color:#7289da;white-space:nowrap;width:160px}
.msg{word-break:break-word}
</style>
</head>
<body>
<h1>💎 Donation Transcript – #${escape(channel.name)}</h1>
<p style="color:#72767d">${messages.length} message(s) exported on ${new Date().toUTCString()}</p>
<table>
<thead><tr><th>Timestamp (UTC)</th><th>Author</th><th>Message</th></tr></thead>
<tbody>${rows}</tbody>
</table>
</body>
</html>`;

    const buffer = Buffer.from(html, 'utf8');
    return new AttachmentBuilder(buffer, { name: `donation-${channel.id}.html` });
  } catch (error) {
    logger.error('❌ Failed to generate donation transcript:', error);
    return null;
  }
}

export async function deleteDonationTicket(channel, deleter) {
  try {
    const ticketData = requireDonationTicket(await getDonationTicketData(channel.guild.id, channel.id), channel);

    const deleteEmbed = createEmbed({
      title: 'Donation Ticket Deleted',
      description: `🗑️ This donation ticket will be permanently deleted in ${TICKET_DELETE_DELAY_SECONDS} seconds.`,
      color: '#e74c3c',
      footer: { text: `Donation Ticket ID: ${ticketData.id}` }
    });

    await channel.send({ embeds: [deleteEmbed] });

    await logDonationEvent({
      client: channel.client,
      guildId: channel.guild.id,
      event: {
        type: 'delete',
        ticketId: channel.id,
        ticketNumber: ticketData.id,
        userId: ticketData.userId,
        executorId: deleter.id,
        metadata: { deletedAt: new Date().toISOString() }
      }
    });

    setTimeout(async () => {
      try {
        const attachment = await generateTranscript(channel);

        if (attachment) {
          const guildConfig = await getGuildConfig(channel.client, channel.guild.id);
          if (guildConfig.donationTranscriptChannelId) {
            const transcriptChannel = await channel.client.channels.fetch(guildConfig.donationTranscriptChannelId).catch(() => null);
            if (transcriptChannel && transcriptChannel.isSendable()) {
              const transcriptEmbed = buildStandardLogEmbed({
                color: 0x3498db,
                title: 'Donation Ticket Transcript',
                description: [
                  formatLogLine('Ticket', `#${ticketData.id}`),
                  formatLogLine('Channel', `#${channel.name}`),
                  formatLogLine('Generated', `<t:${Math.floor(Date.now() / 1000)}:F>`),
                ].join('\n'),
                footer: deleter?.username
                  ? { text: `Deleted by ${deleter.username}`, iconURL: deleter.displayAvatarURL?.() }
                  : undefined,
                timestamp: true,
              });

              await transcriptChannel.send({
                embeds: [transcriptEmbed],
                files: [attachment]
              });
            }
          }
        }

        await channel.delete('Donation ticket deleted permanently');
      } catch (error) {
        logger.error('❌ Unexpected error during donation ticket deletion:', error);
      }
    }, TICKET_DELETE_DELAY_MS);

    return ticketData;
  } catch (error) {
    rethrowDonationError(error, 'deleteDonationTicket', 'Failed to delete donation ticket. Please try again in a moment.', { guildId: channel?.guild?.id, channelId: channel?.id, deleterId: deleter?.id });
  }
}

export async function unclaimDonationTicket(channel, unclaimer) {
  try {
    const ticketData = requireDonationTicket(await getDonationTicketData(channel.guild.id, channel.id), channel);

    if (!ticketData.claimedBy) {
      donationUserError(
        'Donation ticket not claimed',
        'This donation ticket is not currently claimed.',
        ErrorTypes.VALIDATION,
        { channelId: channel.id, operation: 'unclaimDonationTicket' }
      );
    }

    if (ticketData.claimedBy !== unclaimer.id && !unclaimer.permissions.has(PermissionFlagsBits.ManageChannels)) {
      donationUserError(
        'Cannot unclaim donation ticket',
        'You can only unclaim your own tickets or need Manage Channels permission.',
        ErrorTypes.PERMISSION,
        { channelId: channel.id, operation: 'unclaimDonationTicket' }
      );
    }

    const previousClaimer = ticketData.claimedBy;
    ticketData.claimedBy = null;
    ticketData.claimedAt = null;

    await saveDonationTicketData(channel.guild.id, channel.id, ticketData);

    const messages = await channel.messages.fetch();
    const ticketMessage = messages.find(m =>
      m.embeds.length > 0 &&
      m.embeds[0].title?.startsWith('Donation #')
    );

    if (ticketMessage) {
      const embed = ticketMessage.embeds[0];
      const claimedField = embed.fields?.find(f => f.name === 'Claimed By');
      if (claimedField) claimedField.value = 'Not claimed';

      const row = buildDonationControlRow();
      await ticketMessage.edit({ embeds: [embed], components: [row] });
    }

    const claimMessage = messages.find(m =>
      m.embeds.length > 0 &&
      (m.embeds[0].title === 'Donation Ticket Claimed' || m.embeds[0].title === 'Donation Ticket Unclaimed')
    );

    const unclaimEmbed = createEmbed({
      title: 'Donation Ticket Unclaimed',
      description: `🔓 ${unclaimer} has unclaimed this donation ticket!`,
      color: '#f39c12'
    });

    if (claimMessage) {
      await claimMessage.edit({ embeds: [unclaimEmbed], components: [] });
    } else {
      await channel.send({ embeds: [unclaimEmbed] });
    }

    await logDonationEvent({
      client: channel.client,
      guildId: channel.guild.id,
      event: {
        type: 'unclaim',
        ticketId: channel.id,
        ticketNumber: ticketData.id,
        userId: ticketData.userId,
        executorId: unclaimer.id,
        metadata: { previousClaimer }
      }
    });

    return ticketData;
  } catch (error) {
    rethrowDonationError(error, 'unclaimDonationTicket', 'Failed to unclaim donation ticket. Please try again in a moment.', { guildId: channel?.guild?.id, channelId: channel?.id, unclaimerId: unclaimer?.id });
  }
}
```[cite: 3]

---

### 2. `src/handlers/donationButtons.js`

```javascript
import {
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  AttachmentBuilder,
  MessageFlags,
} from 'discord.js';
import QRCode from 'qrcode';
import { createEmbed, successEmbed } from '../utils/embeds.js';
import {
  createDonationTicket,
  closeDonationTicket,
  claimDonationTicket,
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
import { getDonationTicketData, saveDonationTicketData } from '../utils/database.js';
import { generatePayoraQris, getPayoraQrisStatus, isPayoraPaidStatus } from '../services/payoraService.js';

const PAYPAL_TARGET = 'admin@domain-kamu.com'; // Ganti dengan email atau @paypal.me resmi kamu
const INVOICE_TIMEOUT_MS = 15 * 60 * 1000; // 15 menit

const STATUS_LIGHTS = {
  unpaid: '🔴',
  paid: '🟢',
  claimed: '🟡',
  done: '✅',
};

const agreedDonationMessages = new Set();
const agreedDonationChannels = new Set();
const submittedDonationForms = new Map();
const agreedTermsInteractions = new Map();
const savedDonationTranscripts = new Map();
const activeInvoiceTimers = new Map();

function clearInvoiceExpiryTimer(channelId) {
  const key = String(channelId || '');
  const existing = activeInvoiceTimers.get(key);
  if (existing) {
    clearTimeout(existing);
    activeInvoiceTimers.delete(key);
  }
}

function scheduleInvoiceExpiryTimer({ client, guild, channel, message, user, oldEmbed, durationMs = INVOICE_TIMEOUT_MS }) {
  if (!channel?.id) return;
  const key = String(channel.id);
  clearInvoiceExpiryTimer(key);

  const timer = setTimeout(async () => {
    activeInvoiceTimers.delete(key);
    try {
      const latestTicketData = await getDonationTicketData(guild.id, channel.id).catch(() => null);
      const paymentStatus = latestTicketData?.payment?.status;
      const fulfillmentStatus = latestTicketData?.fulfillment?.status;

      if (
        paymentStatus === 'paid' ||
        paymentStatus === 'confirmed' ||
        fulfillmentStatus === 'on_process' ||
        fulfillmentStatus === 'completed'
      ) {
        return;
      }

      if (message && oldEmbed) {
        const updatedFields = (oldEmbed.fields || []).map((f) =>
          f.name === 'Pembayaran'
            ? { name: 'Pembayaran', value: 'EXPIRED - Payment time limit exceeded', inline: false }
            : f
        );

        const expiredEmbed = applyServerBranding(
          createEmbed({
            title: 'Invoice Expired',
            description: `${oldEmbed.description || `Hello ${user}`}\n\nWaktu pembayaran telah habis. Invoice otomatis dibatalkan dan tiket akan dihapus.`,
            color: '#ED4245',
            fields: updatedFields,
          }),
          guild,
          '#ED4245'
        );

        await message.edit({
          embeds: [expiredEmbed],
          components: [],
        }).catch(() => {});
      }

      const botMember = guild.members?.me || (await guild.members?.fetchMe?.().catch(() => null));
      if (botMember) {
        await deleteDonationTicket(channel, botMember).catch(() => {});
      } else {
        await channel.delete('Invoice expired (payment timeout)').catch(() => {});
      }
    } catch (err) {
      logger.error('Error handling automatic invoice expiration:', { channelId: channel.id, error: err.message });
    }
  }, durationMs);

  if (typeof timer.unref === 'function') {
    timer.unref();
  }
  activeInvoiceTimers.set(key, timer);
}

function hasAgreedDonationTerms(messageId, channelId) {
  if (messageId && agreedDonationMessages.has(String(messageId))) return true;
  if (channelId && agreedDonationChannels.has(String(channelId))) return true;
  return false;
}

function markDonationTermsAgreed(messageId, channelId) {
  if (messageId) agreedDonationMessages.add(String(messageId));
  if (channelId) agreedDonationChannels.add(String(channelId));
}

function applyServerBranding(embed, guild, color = '#57F287') {
  const brandName = guild?.name || 'RF Online : Absolute Zero';
  const brandIcon = guild?.iconURL() || undefined;

  if (embed && typeof embed.setColor === 'function') {
    embed.setColor(color);
  }
  if (embed && typeof embed.setFooter === 'function') {
    embed.setFooter({ text: brandName, iconURL: brandIcon });
  }
  if (embed && typeof embed.setTimestamp === 'function') {
    embed.setTimestamp();
  }
  return embed;
}

async function setChannelStatusLight(channel, stage) {
  const light = STATUS_LIGHTS[stage];
  if (!channel || !light || typeof channel.setName !== 'function' || !channel.name) return;

  const cleanedName = channel.name
    .replace(/^(🔴|🟢|🟡|✅|📌)[\s-]*/u, '')
    .trim();
  const baseName = cleanedName || channel.id;
  const targetName = `${light}-${baseName}`.slice(0, 100);

  if (channel.name === targetName) return;

  await channel.setName(targetName).catch((err) => {
    logger.warn('Failed to update channel status light:', { channelId: channel.id, targetName, error: err.message });
  });
}

async function captureChannelTranscript(channel, guild) {
  if (!channel?.messages?.fetch) return null;

  const fetched = await channel.messages.fetch({ limit: 100 }).catch(() => null);
  if (!fetched) return null;

  const messages = [...fetched.values()].reverse();
  const lines = [
    '====================================================',
    'TRANSCRIPT DONATION TICKET',
    `Server  : ${guild?.name || 'RF Online : Absolute Zero'}`,
    `Channel : #${channel.name} (${channel.id})`,
    `Exported: ${new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB`,
    '====================================================',
    '',
  ];

  for (const msg of messages) {
    const time = msg.createdAt.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
    const author = `${msg.author?.tag || 'Unknown'} (${msg.author?.id || '-'})`;
    lines.push(`[${time}] ${author}:`);
    if (msg.content) {
      lines.push(`  ${msg.content}`);
    }
    for (const emb of msg.embeds || []) {
      if (emb.title) lines.push(`  [Embed Title] ${emb.title}`);
      if (emb.description) lines.push(`  [Embed Desc] ${emb.description.replace(/\n/g, ' | ')}`);
      for (const f of emb.fields || []) {
        lines.push(`    - ${f.name}: ${f.value.replace(/\n/g, ' ')}`);
      }
    }
    for (const att of msg.attachments?.values() || []) {
      lines.push(`  [Attachment] ${att.name}: ${att.url}`);
    }
    lines.push('');
  }

  const content = lines.join('\n');
  const fileName = `transcript-${channel.name.replace(/[^\w-]+/g, '_') || channel.id}.txt`;

  savedDonationTranscripts.set(String(channel.id), {
    fileName,
    content,
    channelName: channel.name,
    createdAt: Date.now(),
  });

  return { fileName, content };
}

function buildTranscriptButtonRow(channelId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`donation_view_transcript:${channelId}`)
      .setLabel('View Transcript')
      .setEmoji('📄')
      .setStyle(ButtonStyle.Secondary)
  );
}

function parseAmountNumber(rawText = '') {
  const cleaned = String(rawText).replace(/[^\d]/g, '');
  const parsed = Number.parseInt(cleaned, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function formatIdr(amount) {
  return `Rp ${Number(amount || 0).toLocaleString('id-ID')}`;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractFieldValue(embed, fieldName, fallback = '-') {
  const found = embed?.fields?.find((f) => f.name === fieldName);
  if (found?.value?.trim()) {
    return found.value.replace(/`/g, '').trim();
  }

  const desc = embed?.description || '';
  const aliasMap = {
    'Package / Total': ['Paket / Nominal', 'Produk / Paket', 'Package / Total'],
    'In-Game Name / ID': ['In-Game Name / ID'],
    'Notes': ['Catatan', 'Notes'],
  };
  const labels = aliasMap[fieldName] || [fieldName];

  for (const label of labels) {
    const escaped = escapeRegExp(label);
    const inlineMatch = desc.match(new RegExp(`\\*\\*${escaped}:\\*\\*\\s*\`?([^\`\\n]+)\`?`));
    if (inlineMatch?.[1]?.trim()) return inlineMatch[1].trim();

    const blockMatch = desc.match(new RegExp(`\\*\\*${escaped}\\*\\*\\n\`?([^\`\\n]+)\`?`));
    if (blockMatch?.[1]?.trim()) return blockMatch[1].trim();
  }

  return fallback;
}

function extractPayoraVisuals(payoraData = {}) {
  const checkoutUrl =
    payoraData?.checkout_url ||
    payoraData?.payment_url ||
    payoraData?.qris_url ||
    payoraData?.url ||
    null;

  const transactionId =
    payoraData?.transaction_id ||
    payoraData?.trx_id ||
    payoraData?.id ||
    payoraData?.reference_id ||
    null;

  const apiTotal = parseAmountNumber(payoraData?.total_amount ?? payoraData?.amount ?? payoraData?.total);

  return { checkoutUrl, transactionId, apiTotal };
}

function extractPayoraQrPayload(payoraData = {}) {
  const candidates = [
    payoraData?.qr_image,
    payoraData?.qr_string,
    payoraData?.qris_string,
    payoraData?.qr_content,
    payoraData?.qr_code,
    payoraData?.qr,
    payoraData?.qr_url,
    payoraData?.image_url,
    payoraData?.qris_url,
  ].filter(Boolean);

  for (const val of candidates) {
    const str = String(val).trim();
    if (str.startsWith('data:image/')) {
      return { type: 'base64', value: str };
    }
    if (/^https?:\/\//i.test(str)) {
      return { type: 'url', value: str };
    }
    if (str.includes('000201') || str.length > 40) {
      return { type: 'raw', value: str };
    }
  }

  return null;
}

async function buildQrisAttachment(payoraData) {
  const qrPayload = extractPayoraQrPayload(payoraData);
  if (!qrPayload) return null;

  if (qrPayload.type === 'base64') {
    const base64Part = qrPayload.value.split(',')[1];
    if (!base64Part) return null;
    const buffer = Buffer.from(base64Part, 'base64');
    return new AttachmentBuilder(buffer, { name: 'qris.png' });
  }

  if (qrPayload.type === 'raw') {
    const buffer = await QRCode.toBuffer(qrPayload.value, {
      type: 'png',
      width: 400,
      margin: 2,
    });
    return new AttachmentBuilder(buffer, { name: 'qris.png' });
  }

  const res = await fetch(qrPayload.value);
  if (!res.ok) return null;
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('image')) return null;

  const arrayBuffer = await res.arrayBuffer();
  return new AttachmentBuilder(Buffer.from(arrayBuffer), { name: 'qris.png' });
}

function buildPaymentInvoiceEmbed({ interaction, oldEmbed, methodKey, payoraData = null, hasQrAttachment = false, expiresAtUnix }) {
  const isQris = methodKey === 'qris';
  const paymentLabel = isQris ? 'QRIS' : 'PayPal';
  const payoraInfo = isQris && payoraData ? extractPayoraVisuals(payoraData) : {};
  const orderId = payoraInfo.transactionId
    ? String(payoraInfo.transactionId)
    : `AZ-${interaction.channelId.slice(-6).toUpperCase()}-${Date.now().toString(36).toUpperCase()}`;

  const cachedForm = submittedDonationForms.get(String(interaction.channelId));
  const packageText = cachedForm?.packageAmount || extractFieldValue(oldEmbed, 'Package / Total');
  const notes = cachedForm?.notes || extractFieldValue(oldEmbed, 'Notes');

  const baseAmount = parseAmountNumber(packageText);
  const adminFee = 0;

  let totalTagihanText = packageText;
  if (isQris && payoraInfo.apiTotal) {
    totalTagihanText = formatIdr(payoraInfo.apiTotal);
  } else if (baseAmount !== null) {
    totalTagihanText = formatIdr(baseAmount + adminFee);
  }

  const deadlineUnix = expiresAtUnix || Math.floor((Date.now() + INVOICE_TIMEOUT_MS) / 1000);

  const instructionText = isQris
    ? [
        hasQrAttachment
          ? 'Scan QRIS di bawah dan bayar sesuai **Total tagihan**.'
          : 'Silakan bayar sesuai **Total tagihan**.',
        '',
        'Setelah membayar, klik **Cek Pembayaran** untuk verifikasi otomatis lewat PayOra.',
      ].join('\n')
    : `Kirim pembayaran ke PayPal **\`${PAYPAL_TARGET}\`** sesuai nominal **${packageText}** dengan catatan Order ID \`${orderId}\`, lalu klik **Confirm Donation**.`;

  const invoiceEmbed = applyServerBranding(createEmbed({
    title: 'Menunggu pembayaran',
    description: [
      `**Order ID / Trx ID:** \`${orderId}\``,
      '',
      '**Hello**',
      `${interaction.user}`,
      '',
      '**Produk / Paket**',
      `${packageText}${notes && notes !== '-' ? `\n*Catatan:* ${notes}` : ''}`,
    ].join('\n'),
    color: '#FEE75C',
    fields: [
      { name: 'Metode pembayaran', value: paymentLabel, inline: true },
      { name: 'Biaya pembayaran', value: formatIdr(adminFee), inline: true },
      { name: 'Total tagihan', value: `**${totalTagihanText}**`, inline: true },
      { name: `${paymentLabel} berlaku sampai`, value: `<t:${deadlineUnix}:F> (<t:${deadlineUnix}:R>)`, inline: false },
      {
        name: 'Pembayaran',
        value: isQris ? 'PayOra QRIS - PENDING' : 'PayPal - PENDING',
        inline: false,
      },
      {
        name: 'Petunjuk pembayaran',
        value: instructionText,
        inline: false,
      },
    ],
  }), interaction.guild, '#FEE75C');

  if (isQris && hasQrAttachment) {
    invoiceEmbed.setImage('attachment://qris.png');
  }

  return invoiceEmbed;
}

async function ensureGuildContext(interaction) {
  if (interaction.inGuild()) return true;
  if (!interaction.replied && !interaction.deferred) {
    await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'This action can only be used in a server.' });
  }
  return false;
}

async function assertDonationPermission(interaction, client, actionLabel, options = {}, timeoutMs = 4000) {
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

async function safeSendInteractionReply(interaction, payload) {
  try {
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply(payload).catch(() => {});
    } else {
      await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral }).catch(() => {});
    }
  } catch {}
}

function buildWelcomeActionRow({ formSubmitted = false, orderConfirmed = false } = {}) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('donation_terms')
      .setLabel('Terms & Conditions')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('donation_open_form')
      .setLabel(formSubmitted ? 'Edit Formulir' : 'Fill Donation Form')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId('donation_confirm_order')
      .setLabel('Konfirmasi')
      .setStyle(ButtonStyle.Success)
      .setDisabled(!formSubmitted || orderConfirmed),
    new ButtonBuilder()
      .setCustomId('donation_close')
      .setLabel('Cancel')
      .setStyle(ButtonStyle.Danger)
      .setEmoji('🔒'),
  );
}

function buildPaymentSelectionRow(welcomeMessageId = '') {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`donation_select_payment:${welcomeMessageId}:qris`)
      .setLabel('QRIS')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`donation_select_payment:${welcomeMessageId}:paypal`)
      .setLabel('PayPal')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`donation_open_form:${welcomeMessageId}`)
      .setLabel('Edit Formulir')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`donation_cancel_invoice:${welcomeMessageId}`)
      .setLabel('Cancel Invoice')
      .setStyle(ButtonStyle.Danger),
  );
}

function buildConfirmDonationRow(welcomeMessageId = '', { showCheckPayment = false } = {}) {
  const buttons = [];

  if (showCheckPayment) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId('donation_check_payment')
        .setLabel('Cek Pembayaran')
        .setStyle(ButtonStyle.Primary),
    );
  } else {
    buttons.push(
      new ButtonBuilder()
        .setCustomId('donation_confirm_order')
        .setLabel('Confirm Donation')
        .setStyle(ButtonStyle.Success),
    );
  }

  buttons.push(
    new ButtonBuilder()
      .setCustomId(`donation_cancel_invoice:${welcomeMessageId}`)
      .setLabel('Cancel Invoice')
      .setStyle(ButtonStyle.Danger),
  );

  return new ActionRowBuilder().addComponents(buttons);
}

function buildStaffProcessRow({ claimed = false, completed = false } = {}) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('donation_order_claim')
      .setLabel('Staff: PROSES')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(claimed || completed),
    new ButtonBuilder()
      .setCustomId('donation_order_complete')
      .setLabel('Staff: SELESAI')
      .setStyle(ButtonStyle.Success)
      .setDisabled(!claimed || completed),
  );
}

const createDonationHandler = {
  name: 'create_donation',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const rateLimitKey = `${interaction.user.id}:create_donation`;
      const allowed = await checkRateLimit(rateLimitKey, 3, 60000);
      if (!allowed) {
        await replyUserError(interaction, { type: ErrorTypes.RATE_LIMIT, message: 'You are creating tickets too quickly. Please wait a minute and try again.' });
        return;
      }

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      const config = await getGuildConfig(client, interaction.guildId);
      const maxTicketsPerUser = config.maxDonationsPerUser || 3;
      const currentTicketCount = await getUserDonationCount(interaction.guildId, interaction.user.id);

      if (currentTicketCount >= maxTicketsPerUser) {
        return await replyUserError(interaction, {
          type: ErrorTypes.UNKNOWN,
          message: `You have reached the maximum number of open tickets (${maxTicketsPerUser}).\n\nPlease close your existing tickets before creating a new one.\n\n**Current Tickets:** ${currentTicketCount}/${maxTicketsPerUser}`,
        });
      }

      const categoryId = config.donationCategoryId || null;

      const { channel } = await createDonationTicket(
        interaction.guild,
        interaction.member,
        categoryId,
        'Waiting for user to submit donation form'
      );

      if (channel) {
        await setChannelStatusLight(channel, 'unpaid');
        const staffMention = config.donationStaffRoleId ? ` <@&${config.donationStaffRoleId}>` : '';

        const welcomeEmbed = applyServerBranding(createEmbed({
          title: 'Donation Ticket',
          description: [
            'Welcome! Before your donation is processed:',
            '',
            '1. Read **Terms & Conditions**, then press **I Agree**.',
            '2. Press **Fill Donation Form** and complete the required details.',
            '3. Press **Konfirmasi** to continue to payment.',
          ].join('\n'),
          color: '#57F287',
        }), interaction.guild, '#57F287');

        await channel.send({
          content: `${interaction.user}${staffMention}`,
          embeds: [welcomeEmbed],
          components: [buildWelcomeActionRow({ formSubmitted: false, orderConfirmed: false })],
          allowedMentions: config.donationStaffRoleId
            ? { roles: [config.donationStaffRoleId], users: [interaction.user.id] }
            : { users: [interaction.user.id] },
        }).catch(() => {});
      }

      const createdEmbed = applyServerBranding(
        successEmbed(
          'Donation Ticket Created',
          `Your donation ticket has been created in ${channel}!\nPlease follow the steps inside the channel.`
        ),
        interaction.guild,
        '#57F287'
      );

      await safeSendInteractionReply(interaction, {
        content: null,
        components: [],
        embeds: [createdEmbed],
      });
    } catch (error) {
      await handleInteractionError(interaction, error, { type: 'button', handler: 'donation', customId: interaction.customId });
    }
  },
};

const donationTermsHandler = {
  name: 'donation_terms',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const config = await getGuildConfig(client, interaction.guildId);
      const customTerms = (config.donationTermsMessage || config.ticketAutoMsgDonation)?.trim();

      const termsEmbed = applyServerBranding(createEmbed({
        title: 'Terms & Conditions',
        description: customTerms || [
          'TERMS & CONDITIONS - DONATION',
          '',
          '1. All donations are voluntary to support server maintenance and development.',
          '2. Processed donations are non-refundable.',
          '3. Ensure your In-Game Name (IGN) / Account ID and package details are correct.',
          '4. Only transfer to official payment channels provided in this ticket.',
        ].join('\n'),
        color: '#57F287',
      }), interaction.guild, '#57F287');

      const agreeRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`donation_terms_agree:${interaction.message.id}`)
          .setLabel('I Agree')
          .setStyle(ButtonStyle.Success)
      );

      await interaction.reply({
        embeds: [termsEmbed],
        components: [agreeRow],
        flags: MessageFlags.Ephemeral,
      });
    } catch (error) {
      logger.error('Error showing donation terms:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Failed to display Terms & Conditions.' });
      }
    }
  },
};

const donationTermsAgreeHandler = {
  name: 'donation_terms_agree',
  async execute(interaction, client, args) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const welcomeMessageId = args?.[0] || interaction.customId.split(':')[1];
      markDonationTermsAgreed(welcomeMessageId, interaction.channelId);

      const agreedEmbed = applyServerBranding(
        successEmbed(
          'Terms & Conditions Agreed',
          'Thank you! You can now press **Fill Donation Form**.'
        ),
        interaction.guild,
        '#57F287'
      );

      await interaction.update({
        embeds: [agreedEmbed],
        components: [],
      }).catch(() => {});

      agreedTermsInteractions.set(`${interaction.channelId}:${interaction.user.id}`, interaction);
    } catch (error) {
      logger.error('Error agreeing donation terms:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Failed to record your agreement.' });
      }
    }
  },
};

const openDonationFormHandler = {
  name: 'donation_open_form',
  async execute(interaction, client, args) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const isEditFlow = Boolean(args?.[0] || interaction.customId.includes(':'));
      const welcomeMessageId = args?.[0] || interaction.customId.split(':')[1] || interaction.message?.id;

      if (!isEditFlow && !hasAgreedDonationTerms(welcomeMessageId, interaction.channelId)) {
        await interaction.reply({
          content: 'Please Read Terms & Conditions, then press **I Agree**.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const modal = new ModalBuilder()
        .setCustomId(`donation_form_modal:${welcomeMessageId || ''}`)
        .setTitle('Donation Form');

      const ignInput = new TextInputBuilder()
        .setCustomId('ign')
        .setLabel('In-Game Name (IGN) / Account ID')
        .setStyle(TextInputStyle.Short)
        .setPlaceholder('Enter your character name or account ID...')
        .setRequired(true)
        .setMaxLength(100);

      const packageInput = new TextInputBuilder()
        .setCustomId('package_amount')
        .setLabel('Donation Package / Amount')
        .setStyle(TextInputStyle.Short)
        .setPlaceholder('Example: VIP Package / 50000...')
        .setRequired(true)
        .setMaxLength(150);

      const notesInput = new TextInputBuilder()
        .setCustomId('notes')
        .setLabel('Additional Notes (Optional)')
        .setStyle(TextInputStyle.Paragraph)
        .setPlaceholder('Any extra notes for admin/staff...')
        .setRequired(false)
        .setMaxLength(500);

      modal.addComponents(
        new ActionRowBuilder().addComponents(ignInput),
        new ActionRowBuilder().addComponents(packageInput),
        new ActionRowBuilder().addComponents(notesInput),
      );

      await interaction.showModal(modal);
    } catch (error) {
      logger.error('Error opening donation form modal:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Failed to open the donation form.' });
      }
    }
  },
};

const donationFormModalHandler = {
  name: 'donation_form_modal',
  async execute(interaction, client, args) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      await interaction.deferUpdate().catch(() => {});

      const termsInteractionKey = `${interaction.channelId}:${interaction.user.id}`;
      const previousTermsInteraction = agreedTermsInteractions.get(termsInteractionKey);
      if (previousTermsInteraction) {
        await previousTermsInteraction.deleteReply().catch(() => {});
        agreedTermsInteractions.delete(termsInteractionKey);
      }

      const ign = interaction.fields.getTextInputValue('ign').trim();
      const packageAmount = interaction.fields.getTextInputValue('package_amount').trim();
      const notes = interaction.fields.getTextInputValue('notes')?.trim() || '-';

      const welcomeMessageId = args?.[0] || interaction.customId.split(':')[1] || '';
      if (welcomeMessageId && interaction.channel) {
        const welcomeMsg = await interaction.channel.messages.fetch(welcomeMessageId).catch(() => null);
        if (welcomeMsg) {
          await welcomeMsg.edit({
            components: [buildWelcomeActionRow({ formSubmitted: true, orderConfirmed: false })],
          }).catch(() => {});
        }
      }

      await setChannelStatusLight(interaction.channel, 'unpaid');

      const orderSummaryEmbed = applyServerBranding(createEmbed({
        title: '📋 Formulir pesanan diterima',
        description: [
          '**Pembeli**',
          `${interaction.user}`,
          '**In-Game Name / ID**',
          `${ign}`,
          '**Paket / Nominal**',
          `${packageAmount}`,
          '**Catatan**',
          `${notes}`,
        ].join('\n'),
        color: '#FEE75C',
      }), interaction.guild, '#FEE75C');

      const recentMessages = await interaction.channel.messages.fetch({ limit: 15 }).catch(() => null);
      const existingSummaryMsg = recentMessages?.find((m) =>
        m.embeds?.[0]?.description?.includes('**Pembeli**') &&
        m.embeds?.[0]?.description?.includes('**Paket / Nominal**')
      );
      const existingPaymentMsg = recentMessages?.find((m) =>
        m.embeds?.[0]?.title?.includes('Pilih Metode Pembayaran')
      );

      let sentSummaryMsg = existingSummaryMsg;
      if (existingPaymentMsg) {
        const updatedChooseEmbed = applyServerBranding(createEmbed({
          title: '💳 Pilih Metode Pembayaran',
          description: [
            `Halo ${interaction.user}, pesanan kamu telah diperbarui!`,
            '',
            `**In-Game Name / ID:** \`${ign}\``,
            `**Paket / Nominal:** \`${packageAmount}\``,
            `**Catatan:** ${notes}`,
            '',
            'Silakan pilih metode pembayaran yang tersedia di bawah ini untuk melanjutkan ke proses invoice:',
            '• **QRIS** — Pembayaran instan & verifikasi otomatis',
            '• **PayPal** — Pembayaran internasional',
          ].join('\n'),
          color: '#57F287',
        }), interaction.guild, '#57F287');

        await existingPaymentMsg.edit({
          embeds: [updatedChooseEmbed],
          components: [buildPaymentSelectionRow(welcomeMessageId)],
        }).catch(() => {});
        sentSummaryMsg = existingPaymentMsg;
      } else if (existingSummaryMsg) {
        await existingSummaryMsg.edit({
          embeds: [orderSummaryEmbed],
          components: [],
        }).catch(() => {});
      } else {
        sentSummaryMsg = await interaction.channel.send({
          embeds: [orderSummaryEmbed],
        }).catch(() => null);
      }

      submittedDonationForms.set(String(interaction.channelId), {
        ign,
        packageAmount,
        notes,
        summaryMessageId: sentSummaryMsg?.id || null,
      });
    } catch (error) {
      logger.error('Error submitting donation form modal:', error);
    }
  },
};

const donationSelectPaymentHandler = {
  name: 'donation_select_payment',
  async execute(interaction, client, args) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const parts = interaction.customId.split(':');
      const welcomeMessageId = args?.[0] ?? parts[1] ?? '';
      const methodKey = (args?.[1] ?? parts[2] ?? '').toLowerCase();

      if (methodKey !== 'qris' && methodKey !== 'paypal') {
        await replyUserError(interaction, {
          type: ErrorTypes.VALIDATION,
          message: 'Invalid payment method selection. Please choose **QRIS** or **PayPal**.',
        });
        return;
      }

      const oldEmbed = interaction.message?.embeds?.[0];
      if (!oldEmbed) {
        await interaction.deferUpdate().catch(() => {});
        return;
      }

      let payoraData = null;
      let qrAttachment = null;
      const expiresAtUnix = Math.floor((Date.now() + INVOICE_TIMEOUT_MS) / 1000);

      if (methodKey === 'qris') {
        const cachedForm = submittedDonationForms.get(String(interaction.channelId));
        const packageText = cachedForm?.packageAmount || extractFieldValue(oldEmbed, 'Package / Total', '');
        const numericAmount = parseAmountNumber(packageText);

        if (!numericAmount) {
          await replyUserError(interaction, {
            type: ErrorTypes.VALIDATION,
            message: 'Nominal pada **Paket / Nominal** belum terbaca sebagai angka. Klik **Edit Formulir** dan sertakan nominal angka (contoh: `50000`).',
          });
          return;
        }

        await interaction.deferUpdate().catch(() => {});
        payoraData = await generatePayoraQris(numericAmount);
        qrAttachment = await buildQrisAttachment(payoraData);
        const { transactionId } = extractPayoraVisuals(payoraData);

        const ticketData = await getDonationTicketData(interaction.guildId, interaction.channelId).catch(() => null);
        if (ticketData && transactionId) {
          ticketData.payment = {
            provider: 'payora',
            method: 'qris',
            transactionId: String(transactionId),
            amount: numericAmount,
            status: 'pending',
            expiresAt: new Date(expiresAtUnix * 1000).toISOString(),
            createdAt: new Date().toISOString(),
          };
          await saveDonationTicketData(interaction.guildId, interaction.channelId, ticketData).catch(() => {});
        }
      } else {
        const ticketData = await getDonationTicketData(interaction.guildId, interaction.channelId).catch(() => null);
        if (ticketData) {
          ticketData.payment = {
            provider: 'paypal',
            method: 'paypal',
            status: 'pending',
            expiresAt: new Date(expiresAtUnix * 1000).toISOString(),
            createdAt: new Date().toISOString(),
          };
          await saveDonationTicketData(interaction.guildId, interaction.channelId, ticketData).catch(() => {});
        }
      }

      await setChannelStatusLight(interaction.channel, 'unpaid');

      const invoiceEmbed = buildPaymentInvoiceEmbed({
        interaction,
        oldEmbed,
        methodKey,
        payoraData,
        hasQrAttachment: Boolean(qrAttachment),
        expiresAtUnix,
      });

      const payload = {
        embeds: [invoiceEmbed],
        files: qrAttachment ? [qrAttachment] : [],
        components: [buildConfirmDonationRow(welcomeMessageId, { showCheckPayment: methodKey === 'qris' })],
      };

      if (interaction.deferred) {
        await interaction.editReply(payload).catch(() => {});
      } else {
        await interaction.update(payload).catch(() => {});
      }

      scheduleInvoiceExpiryTimer({
        client,
        guild: interaction.guild,
        channel: interaction.channel,
        message: interaction.message,
        user: interaction.user,
        oldEmbed: invoiceEmbed,
        durationMs: INVOICE_TIMEOUT_MS,
      });
    } catch (error) {
      logger.error('Error selecting donation payment method:', error);
      if (interaction.deferred) {
        await safeSendInteractionReply(interaction, {
          embeds: [
            applyServerBranding(
              createEmbed({
                title: 'Payment Generation Failed',
                description: `Gagal membuat transaksi pembayaran: ${error.message}`,
                color: '#ED4245',
              }),
              interaction.guild,
              '#ED4245'
            ),
          ],
          files: [],
        });
      } else if (!interaction.replied) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: `Failed to update payment method: ${error.message}` });
      }
    }
  },
};

const donationCheckPaymentHandler = {
  name: 'donation_check_payment',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      const ticketData = await getDonationTicketData(interaction.guildId, interaction.channelId).catch(() => null);
      const transactionId = ticketData?.payment?.transactionId;

      if (!transactionId) {
        await safeSendInteractionReply(interaction, {
          embeds: [
            applyServerBranding(
              createEmbed({
                title: 'Transaction Not Found',
                description: 'ID transaksi PayOra tidak ditemukan pada tiket ini. Silakan klik tombol **QRIS** lagi untuk membuat invoice baru.',
                color: '#ED4245',
              }),
              interaction.guild,
              '#ED4245'
            ),
          ],
        });
        return;
      }

      const statusData = await getPayoraQrisStatus(transactionId);
      const paid = isPayoraPaidStatus(statusData);

      if (!paid) {
        const currentStatus = String(
          statusData?.status ?? statusData?.transaction_status ?? 'pending'
        ).toUpperCase();

        await safeSendInteractionReply(interaction, {
          embeds: [
            applyServerBranding(
              createEmbed({
                title: 'Pembayaran Belum Diterima',
                description: `Status transaksi \`${transactionId}\` saat ini masih **${currentStatus}**. Silakan selesaikan pembayaran lalu klik **Cek Pembayaran** kembali.`,
                color: '#FEE75C',
              }),
              interaction.guild,
              '#FEE75C'
            ),
          ],
        });
        return;
      }

      clearInvoiceExpiryTimer(interaction.channelId);

      if (ticketData) {
        ticketData.payment = {
          ...ticketData.payment,
          status: 'paid',
          paidAt: new Date().toISOString(),
        };
        ticketData.fulfillment = {
          ...(ticketData.fulfillment || {}),
          status: 'paid',
        };
        await saveDonationTicketData(interaction.guildId, interaction.channelId, ticketData).catch(() => {});
      }
      await setChannelStatusLight(interaction.channel, 'paid');

      const oldEmbed = interaction.message?.embeds?.[0];
      if (oldEmbed && interaction.message) {
        const updatedFields = oldEmbed.fields.map((f) =>
          f.name === 'Pembayaran'
            ? { name: 'Pembayaran', value: `PayOra QRIS - PAID (${transactionId})`, inline: false }
            : f
        );

        const paidEmbed = applyServerBranding(
          createEmbed({
            title: 'Pembayaran Diterima — Menunggu Diproses Staff',
            description: `${oldEmbed.description || `Hello ${interaction.user}`}\n\nPembayaran QRIS telah terverifikasi. Tiket dibiarkan terbuka; staf silakan klik **Staff: PROSES** untuk memproses lalu **Staff: SELESAI** setelah donasi dikirim.`,
            color: '#57F287',
            fields: updatedFields,
          }),
          interaction.guild,
          '#57F287'
        );

        await interaction.message.edit({
          embeds: [paidEmbed],
          components: [buildStaffProcessRow({ claimed: false, completed: false })],
        }).catch(() => {});
      }

      const config = await getGuildConfig(client, interaction.guildId).catch(() => ({}));
      const staffMention = config.donationStaffRoleId ? `<@&${config.donationStaffRoleId}> ` : '';
      await interaction.channel.send({
        content: `${staffMention}Pembayaran QRIS untuk ${interaction.user} (\`${transactionId}\`) sudah **LUNAS**. Silakan tunggu staff untuk mulai memproses donasi.`,
        allowedMentions: config.donationStaffRoleId
          ? { roles: [config.donationStaffRoleId], users: [interaction.user.id] }
          : { users: [interaction.user.id] },
      }).catch(() => {});

      await safeSendInteractionReply(interaction, {
        embeds: [
          applyServerBranding(
            successEmbed('Pembayaran Terverifikasi', `Transaksi \`${transactionId}\` sudah **LUNAS**. Silakan tunggu staff untuk mulai memproses donasi.`),
            interaction.guild,
            '#57F287'
          ),
        ],
      });
    } catch (error) {
      logger.error('Error checking PayOra payment status:', error);
      await safeSendInteractionReply(interaction, {
        embeds: [
          applyServerBranding(
            createEmbed({
              title: 'Gagal Mengecek Pembayaran',
              description: error.userMessage || error.message || 'Gagal mengecek status pembayaran.',
              color: '#ED4245',
            }),
            interaction.guild,
            '#ED4245'
          ),
        ],
      });
    }
  },
};

const donationOrderClaimHandler = {
  name: 'donation_order_claim',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      const config = await getGuildConfig(client, interaction.guildId).catch(() => ({}));
      const hasStaffRole = config?.donationStaffRoleId
        ? interaction.member?.roles?.cache?.has(config.donationStaffRoleId)
        : false;
      const hasManageChannels =
        interaction.memberPermissions?.has('ManageChannels') ||
        interaction.memberPermissions?.has('Administrator');

      if (!hasStaffRole && !hasManageChannels) {
        await assertDonationPermission(interaction, client, 'claim donation processing', {}, 4000);
      }

      clearInvoiceExpiryTimer(interaction.channelId);

      const ticketData = await getDonationTicketData(interaction.guildId, interaction.channelId).catch(() => null);
      if (ticketData) {
        ticketData.fulfillment = {
          ...(ticketData.fulfillment || {}),
          status: 'on_process',
          claimedBy: interaction.user.id,
          claimedAt: new Date().toISOString(),
        };
        await saveDonationTicketData(interaction.guildId, interaction.channelId, ticketData).catch(() => {});
      }

      await setChannelStatusLight(interaction.channel, 'claimed');

      const oldEmbed = interaction.message?.embeds?.[0];
      if (oldEmbed && interaction.message) {
        const updatedEmbed = applyServerBranding(
          createEmbed({
            title: 'Donasi Sedang Diproses',
            description: `${oldEmbed.description || ''}\n\nSedang diproses oleh ${interaction.user} (**ON PROCESS**). Klik **Staff: SELESAI** setelah donasi dikirim.`,
            color: '#FEE75C',
            fields: oldEmbed.fields,
          }),
          interaction.guild,
          '#FEE75C'
        );

        await interaction.message.edit({
          embeds: [updatedEmbed],
          components: [buildStaffProcessRow({ claimed: true, completed: false })],
        }).catch(() => {});
      }

      await interaction.channel.send({
        content: `Donasi sedang diproses (**ON PROCESS**) oleh ${interaction.user}.`,
      }).catch(() => {});

      await safeSendInteractionReply(interaction, {
        embeds: [
          applyServerBranding(
            successEmbed('Order Diproses', 'Kamu telah mengambil proses donasi ini (**ON PROCESS**). Tombol **Staff: SELESAI** sekarang aktif.'),
            interaction.guild,
            '#FEE75C'
          ),
        ],
      });
    } catch (error) {
      logger.error('Error claiming donation order:', error);
      await safeSendInteractionReply(interaction, {
        embeds: [
          applyServerBranding(
            createEmbed({
              title: 'Gagal Memproses Donasi',
              description: error.userMessage || error.message || 'Terjadi kesalahan saat memproses donasi.',
              color: '#ED4245',
            }),
            interaction.guild,
            '#ED4245'
          ),
        ],
      });
    }
  },
};

const donationOrderCompleteHandler = {
  name: 'donation_order_complete',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      const config = await getGuildConfig(client, interaction.guildId).catch(() => ({}));
      const hasStaffRole = config?.donationStaffRoleId
        ? interaction.member?.roles?.cache?.has(config.donationStaffRoleId)
        : false;
      const hasManageChannels =
        interaction.memberPermissions?.has('ManageChannels') ||
        interaction.memberPermissions?.has('Administrator');

      if (!hasStaffRole && !hasManageChannels) {
        await assertDonationPermission(interaction, client, 'complete donation processing', {}, 4000);
      }

      clearInvoiceExpiryTimer(interaction.channelId);

      const ticketData = await getDonationTicketData(interaction.guildId, interaction.channelId).catch(() => null);
      if (ticketData) {
        ticketData.fulfillment = {
          ...(ticketData.fulfillment || {}),
          status: 'completed',
          completedBy: interaction.user.id,
          completedAt: new Date().toISOString(),
        };
        await saveDonationTicketData(interaction.guildId, interaction.channelId, ticketData).catch(() => {});
      }

      await setChannelStatusLight(interaction.channel, 'done');

      const oldEmbed = interaction.message?.embeds?.[0];
      if (oldEmbed && interaction.message) {
        const completedEmbed = applyServerBranding(
          createEmbed({
            title: 'Donasi Selesai Dikirim',
            description: `${oldEmbed.description || ''}\n\nDonasi telah dikirim dan ditandai **Staff: SELESAI** oleh ${interaction.user}. Tiket akan dihapus otomatis dalam 3 detik.`,
            color: '#57F287',
            fields: oldEmbed.fields,
          }),
          interaction.guild,
          '#57F287'
        );

        await interaction.message.edit({
          embeds: [completedEmbed],
          components: [buildStaffProcessRow({ claimed: true, completed: true })],
        }).catch(() => {});
      }

      await captureChannelTranscript(interaction.channel, interaction.guild);
      const transcriptRow = buildTranscriptButtonRow(interaction.channel.id);

      await closeDonationTicket(interaction.channel, interaction.user, 'done', {
        transcriptRow,
        sendDm: true,
      }).catch(() => {});

      await safeSendInteractionReply(interaction, {
        embeds: [
          applyServerBranding(
            successEmbed('Donasi Selesai & Ditutup', 'Tiket selesai diproses, tombol transkrip disertakan pada DM penutupan tiket, dan channel akan dihapus otomatis dalam **3 detik**.'),
            interaction.guild,
            '#57F287'
          ),
        ],
      });

      setTimeout(async () => {
        try {
          await deleteDonationTicket(interaction.channel, interaction.member);
        } catch {
          await interaction.channel?.delete('Donation order completed').catch(() => {});
        }
      }, 3000);
    } catch (error) {
      logger.error('Error completing donation order:', error);
      await safeSendInteractionReply(interaction, {
        embeds: [
          applyServerBranding(
            createEmbed({
              title: 'Gagal Menyelesaikan Donasi',
              description: error.userMessage || error.message || 'Terjadi kesalahan saat menandai donasi selesai.',
              color: '#ED4245',
            }),
            interaction.guild,
            '#ED4245'
          ),
        ],
      });
    }
  },
};

const donationViewTranscriptHandler = {
  name: 'donation_view_transcript',
  async execute(interaction, _client, args) {
    try {
      const channelId = args?.[0] || interaction.customId.split(':')[1] || interaction.channelId;
      const stored = savedDonationTranscripts.get(String(channelId));

      if (!stored) {
        await interaction.reply({
          content: 'Transkrip tidak ditemukan atau bot baru saja restart. Silakan hubungi staf untuk arsip transkrip.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const attachment = new AttachmentBuilder(Buffer.from(stored.content, 'utf-8'), {
        name: stored.fileName,
      });

      await interaction.reply({
        content: `📄 Berikut transkrip untuk **#${stored.channelName}**:`,
        files: [attachment],
        flags: MessageFlags.Ephemeral,
      });
    } catch (error) {
      logger.error('Error viewing donation transcript:', error);
    }
  },
};

const donationCancelInvoiceHandler = {
  name: 'donation_cancel_invoice',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'cancel this donation invoice', { allowTicketCreator: true }, 4000);
      clearInvoiceExpiryTimer(interaction.channelId);

      const oldEmbed = interaction.message?.embeds?.[0];

      if (oldEmbed) {
        const updatedFields = oldEmbed.fields.map((f) =>
          f.name === 'Pembayaran'
            ? { name: 'Pembayaran', value: 'CANCELLED - Cancelled by user', inline: false }
            : f
        );

        const cancelledEmbed = applyServerBranding(createEmbed({
          title: 'Invoice Cancelled',
          description: `${oldEmbed.description || `Hello ${interaction.user}`}\n\nInvoice cancelled by ${interaction.user}. This ticket channel will be deleted shortly.`,
          color: '#ED4245',
          fields: updatedFields,
        }), interaction.guild, '#ED4245');

        await interaction.update({
          embeds: [cancelledEmbed],
          components: [],
        }).catch(() => {});
      } else {
        await interaction.deferUpdate().catch(() => {});
      }

      await deleteDonationTicket(interaction.channel, interaction.member).catch(() => {});
    } catch (error) {
      logger.error('Error cancelling donation invoice and deleting channel:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Failed to cancel invoice and delete ticket channel.' });
      }
    }
  },
};

const donationConfirmOrderHandler = {
  name: 'donation_confirm_order',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const config = await getGuildConfig(client, interaction.guildId).catch(() => ({}));
      const clickedEmbed = interaction.message?.embeds?.[0];

      const isWelcomeMessage = interaction.message?.components?.some((row) =>
        row.components?.some((c) => c.customId === 'donation_open_form' || c.customId === 'donation_terms')
      );

      // Tahap 1: User klik tombol hijau "Konfirmasi" pada pesan welcome setelah isi formulir
      if (isWelcomeMessage) {
        const cachedForm = submittedDonationForms.get(String(interaction.channelId));
        let summaryMsg = null;

        if (cachedForm?.summaryMessageId) {
          summaryMsg = await interaction.channel?.messages?.fetch(cachedForm.summaryMessageId).catch(() => null);
        }

        if (!summaryMsg) {
          const recentMessages = await interaction.channel?.messages?.fetch({ limit: 20 }).catch(() => null);
          summaryMsg = recentMessages?.find((m) =>
            m.embeds?.[0]?.description?.includes('**Pembeli**') &&
            m.embeds?.[0]?.description?.includes('**Paket / Nominal**')
          );
        }

        if (!summaryMsg && !cachedForm) {
          await interaction.reply({
            content: 'Silakan isi **Fill Donation Form** terlebih dahulu sebelum menekan **Konfirmasi**.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const oldSummaryEmbed = summaryMsg?.embeds?.[0];
        const ign = cachedForm?.ign || extractFieldValue(oldSummaryEmbed, 'In-Game Name / ID');
        const packageAmount = cachedForm?.packageAmount || extractFieldValue(oldSummaryEmbed, 'Package / Total');
        const notes = cachedForm?.notes || extractFieldValue(oldSummaryEmbed, 'Notes');

        const choosePaymentEmbed = applyServerBranding(createEmbed({
          title: '💳 Pilih Metode Pembayaran',
          description: [
            `Halo ${interaction.user}, pesanan kamu telah dikonfirmasi!`,
            '',
            `**In-Game Name / ID:** \`${ign}\``,
            `**Paket / Nominal:** \`${packageAmount}\``,
            `**Catatan:** ${notes}`,
            '',
            'Silakan pilih metode pembayaran yang tersedia di bawah ini untuk melanjutkan ke proses invoice:',
            '• **QRIS** — Pembayaran instan & verifikasi otomatis',
            '• **PayPal** — Pembayaran internasional',
          ].join('\n'),
          color: '#57F287',
        }), interaction.guild, '#57F287');

        await interaction.deferUpdate().catch(() => {});
        const welcomeMessageId = interaction.message.id;
        await interaction.message.delete().catch(() => {});

        if (summaryMsg) {
          await summaryMsg.edit({
            embeds: [choosePaymentEmbed],
            components: [buildPaymentSelectionRow(welcomeMessageId)],
          }).catch(() => {});
        } else {
          const sentMsg = await interaction.channel.send({
            embeds: [choosePaymentEmbed],
            components: [buildPaymentSelectionRow(welcomeMessageId)],
          }).catch(() => null);
          submittedDonationForms.set(String(interaction.channelId), {
            ign,
            packageAmount,
            notes,
            summaryMessageId: sentMsg?.id || null,
          });
        }
        return;
      }

      // Tahap 2: User klik "Confirm Donation" pada embed invoice pembayaran (khusus PayPal)
      const oldEmbed = clickedEmbed;
      const paymentField = oldEmbed?.fields?.find(
        (f) => f.name === 'Metode pembayaran' || f.name === 'Payment Method'
      );

      if (!paymentField || paymentField.value === 'Not selected yet') {
        await interaction.reply({
          content: 'Please select **QRIS** or **PayPal** first before pressing **Confirm Donation**.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (paymentField.value.toUpperCase().includes('QRIS')) {
        await interaction.reply({
          content: 'Pembayaran QRIS diverifikasi otomatis. Silakan klik **Cek Pembayaran** setelah melakukan scan & transfer.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      clearInvoiceExpiryTimer(interaction.channelId);

      const ticketData = await getDonationTicketData(interaction.guildId, interaction.channelId).catch(() => null);
      if (ticketData) {
        ticketData.payment = {
          ...(ticketData.payment || {}),
          status: 'confirmed',
          confirmedAt: new Date().toISOString(),
        };
        await saveDonationTicketData(interaction.guildId, interaction.channelId, ticketData).catch(() => {});
      }

      await setChannelStatusLight(interaction.channel, 'paid');

      if (oldEmbed) {
        const updatedFields = oldEmbed.fields.map((f) =>
          f.name === 'Pembayaran'
            ? { name: 'Pembayaran', value: `${paymentField.value} - CONFIRMED (Waiting for Staff Processing)`, inline: false }
            : f
        );

        const confirmedEmbed = applyServerBranding(createEmbed({
          title: 'Konfirmasi pembayaran dikirim',
          description: `${oldEmbed.description || `Hello ${interaction.user}`}\n\nPembayaran dikonfirmasi. Staf silakan klik **Staff: PROSES** untuk memproses lalu **Staff: SELESAI** setelah donasi dikirim.`,
          color: '#57F287',
          fields: updatedFields,
        }), interaction.guild, '#57F287');

        await interaction.update({
          embeds: [confirmedEmbed],
          components: [buildStaffProcessRow({ claimed: false, completed: false })],
        }).catch(() => {});
      } else {
        await interaction.deferUpdate().catch(() => {});
      }

      const staffMention = config.donationStaffRoleId ? `<@&${config.donationStaffRoleId}> ` : '';
      await interaction.channel.send({
        content: `${staffMention}${interaction.user} telah mengonfirmasi pembayaran (${paymentField.value}). Silakan tunggu staff untuk mulai memproses donasi.`,
        allowedMentions: config.donationStaffRoleId
          ? { roles: [config.donationStaffRoleId], users: [interaction.user.id] }
          : { users: [interaction.user.id] },
      }).catch(() => {});
    } catch (error) {
      logger.error('Error confirming donation order:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Failed to confirm donation.' });
      }
    }
  },
};

const closeDonationHandler = {
  name: 'donation_close',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'close this donation ticket', { allowTicketCreator: true }, 4000);
      clearInvoiceExpiryTimer(interaction.channelId);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      await deleteDonationTicket(interaction.channel, interaction.member).catch(() => {});
      const deletedEmbed = applyServerBranding(
        successEmbed('Donation Ticket Deleted', 'This donation ticket will be deleted shortly.'),
        interaction.guild,
        '#57F287'
      );
      await safeSendInteractionReply(interaction, { embeds: [deletedEmbed] });
    } catch (error) {
      logger.error('Error deleting donation ticket on close button:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Failed to delete the donation ticket.' });
      }
    }
  },
};

const closeDonationModalHandler = {
  name: 'donation_close_modal',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'close this donation ticket', { allowTicketCreator: true }, 4000);
      clearInvoiceExpiryTimer(interaction.channelId);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      await deleteDonationTicket(interaction.channel, interaction.member).catch(() => {});
      const deletedEmbed = applyServerBranding(
        successEmbed('Donation Ticket Deleted', 'This donation ticket will be deleted shortly.'),
        interaction.guild,
        '#57F287'
      );
      await safeSendInteractionReply(interaction, { embeds: [deletedEmbed] });
    } catch (error) {
      logger.error('Error submitting close donation modal:', error);
    }
  },
};

const claimDonationHandler = {
  name: 'donation_claim',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'claim donation tickets', {}, 4000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      await claimDonationTicket(interaction.channel, interaction.user).catch(() => {});
      const claimedEmbed = applyServerBranding(
        successEmbed('Donation Ticket Claimed', 'You have claimed this donation ticket.'),
        interaction.guild,
        '#57F287'
      );
      await safeSendInteractionReply(interaction, { embeds: [claimedEmbed] });
    } catch (error) {
      logger.error('Error claiming donation ticket:', error);
    }
  },
};

const pinDonationHandler = {
  name: 'donation_pin',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'pin donation tickets', {}, 4000);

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
        await channel.edit({ name: newName, position: 999 }).catch(() => {});
        const unpinnedEmbed = applyServerBranding(createEmbed({
          title: 'Donation Ticket Unpinned',
          description: 'This donation ticket has been unpinned.',
          color: '#57F287',
        }), interaction.guild, '#57F287');
        await safeSendInteractionReply(interaction, {
          embeds: [unpinnedEmbed],
        });
      } else {
        const pinnedName = `📌 ${channel.name}`;
        await channel.edit({ name: pinnedName, position: 0 }).catch(() => {});
        const pinnedEmbed = applyServerBranding(createEmbed({
          title: 'Donation Ticket Pinned',
          description: 'This donation ticket has been pinned to the top of the category.',
          color: '#57F287',
        }), interaction.guild, '#57F287');
        await safeSendInteractionReply(interaction, {
          embeds: [pinnedEmbed],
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
          metadata: { isPinned: !hasPinEmoji },
        },
      }).catch(() => {});
    } catch (error) {
      logger.error('Error pinning/unpinning donation ticket:', error);
    }
  },
};

const unclaimDonationHandler = {
  name: 'donation_unclaim',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'unclaim donation tickets', {}, 4000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      await unclaimDonationTicket(interaction.channel, interaction.member).catch(() => {});
      const unclaimedEmbed = applyServerBranding(
        successEmbed('Donation Ticket Unclaimed', 'This donation ticket has been unclaimed.'),
        interaction.guild,
        '#57F287'
      );
      await safeSendInteractionReply(interaction, { embeds: [unclaimedEmbed] });
    } catch (error) {
      logger.error('Error unclaiming donation ticket:', error);
    }
  },
};

const reopenDonationHandler = {
  name: 'donation_reopen',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'reopen donation tickets', {}, 4000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      const { openCategoryMoveFailed } = await reopenDonationTicket(interaction.channel, interaction.member).catch(() => ({ openCategoryMoveFailed: false }));
      let reopenMessage = 'This donation ticket has been reopened.';
      if (openCategoryMoveFailed) {
        reopenMessage += ' Note: Could not move the channel back to the open donations category.';
      }
      const reopenedEmbed = applyServerBranding(
        successEmbed('Donation Ticket Reopened', reopenMessage),
        interaction.guild,
        '#57F287'
      );
      await safeSendInteractionReply(interaction, { embeds: [reopenedEmbed] });
    } catch (error) {
      logger.error('Error reopening donation ticket:', error);
    }
  },
};

const deleteDonationHandler = {
  name: 'donation_delete',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'delete donation tickets', {}, 4000);
      clearInvoiceExpiryTimer(interaction.channelId);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      await deleteDonationTicket(interaction.channel, interaction.member).catch(() => {});
      const deletedEmbed = applyServerBranding(
        successEmbed('Donation Ticket Deleted', 'This donation ticket will be deleted shortly.'),
        interaction.guild,
        '#57F287'
      );
      await safeSendInteractionReply(interaction, { embeds: [deletedEmbed] });
    } catch (error) {
      logger.error('Error deleting donation ticket:', error);
    }
  },
};

export default createDonationHandler;
export {
  donationTermsHandler,
  donationTermsAgreeHandler,
  openDonationFormHandler,
  donationFormModalHandler,
  donationSelectPaymentHandler,
  donationCheckPaymentHandler,
  donationOrderClaimHandler,
  donationOrderCompleteHandler,
  donationViewTranscriptHandler,
  donationCancelInvoiceHandler,
  donationConfirmOrderHandler,
  closeDonationModalHandler,
  closeDonationHandler,
  claimDonationHandler,
  pinDonationHandler,
  unclaimDonationHandler,
  reopenDonationHandler,
  deleteDonationHandler,
};
```[cite: 1]
