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
import { getTicketData, saveTicketData, getOpenTicketCountForUser, incrementTicketCounter } from '../utils/database.js';
import { logger } from '../utils/logger.js';
import { createEmbed } from '../utils/embeds.js';
import { logDonationEvent } from '../utils/ticket/donationLogging.js';
import { createError, ErrorTypes } from '../utils/errorHandler.js';
import { ensureTypedServiceError, wrapServiceBoundary } from '../utils/serviceErrorBoundary.js';
import { PRIORITY_MAP } from '../utils/helpers.js';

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
  return await getOpenTicketCountForUser(guildId, userId);
}, {
  service: DONATION_SERVICE,
  operation: 'getUserDonationCount',
  userMessage: 'Failed to count open donation tickets.',
  context: {},
});

export async function createDonationTicket(guild, member, categoryId, reason = 'No reason provided', priority = 'none') {
  try {
    const config = await getGuildConfig(guild.client, guild.id);
    const ticketConfig = config.tickets || {};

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

    const ticketNumber = await incrementTicketCounter(guild.id);
    let channelName = `donation-${ticketNumber}`;

    if (priority !== 'none') {
      const priorityInfo = PRIORITY_MAP[priority];
      if (priorityInfo) {
        channelName = `${priorityInfo.emoji} ${channelName}`;
      }
    }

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
      priority: priority || 'none',
      reason,
    };

    await saveTicketData(guild.id, channel.id, ticketData);

    const priorityInfo = PRIORITY_MAP[priority] || PRIORITY_MAP.none;

    const embed = createEmbed({
      title: `Donation #${ticketNumber}`,
      description: `${member.toString()}, thanks for creating a donation ticket!\n\n**Details:** ${reason}\n**Priority:** ${priorityInfo.emoji} ${priorityInfo.label}`,
      color: priorityInfo.color,
      fields: [
        { name: 'Status', value: '🟢 Open', inline: true },
        { name: 'Claimed By', value: 'Not claimed', inline: true },
        { name: 'Created', value: `<t:${Math.floor(Date.now() / 1000)}:R>`, inline: true },
      ],
    });

    const row = buildDonationControlRow();

    if (ticketConfig.enablePriority) {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId('donation_priority:low')
          .setLabel('Low')
          .setStyle(ButtonStyle.Secondary)
          .setEmoji('🔵'),
        new ButtonBuilder()
          .setCustomId('donation_priority:high')
          .setLabel('High')
          .setStyle(ButtonStyle.Danger)
          .setEmoji('🔴')
      );
    }

    const staffMention = config.donationStaffRoleId ? ` <@&${config.donationStaffRoleId}>` : '';
    const messageContent = `${member.toString()}${staffMention}`;

    const ticketMessage = await channel.send({
      content: messageContent,
      embeds: [embed],
      components: [row]
    });

    await ticketMessage.pin().catch(() => {});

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
        priority: priority || 'none',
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

export async function closeDonationTicket(channel, closer, reason = 'No reason provided') {
  try {
    const ticketData = requireDonationTicket(await getTicketData(channel.guild.id, channel.id), channel);

    const config = await getGuildConfig(channel.client, channel.guild.id);
    const dmOnClose = config.donationDmOnClose !== false;
    const closedCategoryId = config.donationClosedCategoryId || null;
    let movedToClosedCategory = false;

    ticketData.status = 'closed';
    ticketData.closedBy = closer.id;
    ticketData.closedAt = new Date().toISOString();
    ticketData.closeReason = reason;

    await saveTicketData(channel.guild.id, channel.id, ticketData);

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
          const dmEmbed = createEmbed({
            title: '💎 Your Donation Ticket Has Been Closed',
            description: `Your donation ticket **${channel.name}** has been closed.\n\n**Reason:** ${reason}\n**Closed by:** ${closer.tag}\n**Closed at:** <t:${Math.floor(Date.now() / 1000)}:F>\n\nThank you for your support!`,
            color: '#e74c3c',
            footer: { text: `Donation Ticket ID: ${ticketData.id}` }
          });

          await ticketCreator.send({ embeds: [dmEmbed] });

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
    const ticketData = requireDonationTicket(await getTicketData(channel.guild.id, channel.id), channel);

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

    await saveTicketData(channel.guild.id, channel.id, ticketData);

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
    const ticketData = requireDonationTicket(await getTicketData(channel.guild.id, channel.id), channel);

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

    await saveTicketData(channel.guild.id, channel.id, ticketData);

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
    const ticketData = requireDonationTicket(await getTicketData(channel.guild.id, channel.id), channel);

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
    const ticketData = requireDonationTicket(await getTicketData(channel.guild.id, channel.id), channel);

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

    await saveTicketData(channel.guild.id, channel.id, ticketData);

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

export async function updateDonationPriority(channel, priority, updater) {
  try {
    const ticketData = requireDonationTicket(await getTicketData(channel.guild.id, channel.id), channel);

    const priorityInfo = PRIORITY_MAP[priority];
    if (!priorityInfo) {
      donationUserError(
        'Invalid priority level',
        'Invalid priority level.',
        ErrorTypes.VALIDATION,
        { channelId: channel.id, priority, operation: 'updateDonationPriority' }
      );
    }

    const previousPriority = ticketData.priority;
    ticketData.priority = priority;
    ticketData.priorityUpdatedBy = updater.id;
    ticketData.priorityUpdatedAt = new Date().toISOString();

    await saveTicketData(channel.guild.id, channel.id, ticketData);

    const currentName = channel.name;
    const priorityEmojis = [...new Set(Object.values(PRIORITY_MAP).map((item) => item.emoji).filter(Boolean))];
    const escapedPriorityEmojis = priorityEmojis.map((emoji) => emoji.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const cleanName = escapedPriorityEmojis.length > 0
      ? currentName.replace(new RegExp(`(?:${escapedPriorityEmojis.join('|')})`, 'g'), '').trim()
      : currentName.trim();
    const newName = priority === 'none' ? cleanName : `${priorityInfo.emoji} ${cleanName}`;

    if (newName && newName !== currentName) {
      await channel.setName(newName).catch(() => {});
    }

    const messages = await channel.messages.fetch();
    const ticketMessage = messages.find(m =>
      m.embeds.length > 0 &&
      m.embeds[0].title?.startsWith('Donation #')
    );

    if (ticketMessage) {
      const embed = ticketMessage.embeds[0];
      const updatedEmbed = createEmbed({
        title: embed.title || 'Donation Ticket',
        description: embed.description?.split('\n**Priority:**')[0] + `\n**Priority:** ${priorityInfo.emoji} ${priorityInfo.label}`,
        color: priorityInfo.color,
        fields: embed.fields || [],
        footer: embed.footer
      });

      await ticketMessage.edit({ embeds: [updatedEmbed] });
    }

    const updateEmbed = createEmbed({
      title: 'Priority Updated',
      description: `📊 Donation ticket priority updated to **${priorityInfo.emoji} ${priorityInfo.label}** by ${updater}`,
      color: priorityInfo.color
    });

    await channel.send({ embeds: [updateEmbed] });

    await logDonationEvent({
      client: channel.client,
      guildId: channel.guild.id,
      event: {
        type: 'priority',
        ticketId: channel.id,
        ticketNumber: ticketData.id,
        userId: ticketData.userId,
        executorId: updater.id,
        priority: priority,
        metadata: {
          previousPriority,
          updatedAt: ticketData.priorityUpdatedAt
        }
      }
    });

    return ticketData;
  } catch (error) {
    rethrowDonationError(error, 'updateDonationPriority', 'Failed to update donation priority. Please try again in a moment.', { guildId: channel?.guild?.id, channelId: channel?.id, updaterId: updater?.id, priority });
  }
}
