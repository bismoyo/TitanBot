import { ChannelType } from 'discord.js';
import { getGuildConfig } from '../../services/config/guildConfig.js';
import { logger } from '../logger.js';
import {
  buildStandardLogEmbed,
  formatRatingStars,
  resolveUserAuthor,
} from '../logging/logEmbeds.js';

export async function logDonationEvent({ client, guildId, event }) {
  try {
    const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
    if (!guild) {
      logger.warn(`logDonationEvent invoked without valid guild: ${guildId}`);
      return;
    }

    const config = await getGuildConfig(client, guildId);

    const logChannelId = getLogChannelForEventType(config, event.type);
    if (!logChannelId) {
      return;
    }

    const channel = guild.channels.cache.get(logChannelId) || await guild.channels.fetch(logChannelId).catch(() => null);
    if (!channel) {
      logger.warn(`Donation log channel not found: ${logChannelId} for event type: ${event.type}`);
      return;
    }

    const permissions = channel.permissionsFor(guild.members.me);
    if (!permissions.has(['SendMessages', 'EmbedLinks'])) {
      logger.warn(`Missing permissions in donation log channel: ${logChannelId}`);
      return;
    }

    const embed = await createDonationLogEmbed(guild, event);
    const messageOptions = { embeds: [embed] };

    if (event.attachments && event.attachments.length > 0) {
      messageOptions.files = event.attachments;
    }

    await channel.send(messageOptions);
    logger.info(`Donation event logged: ${event.type} in guild ${guildId}`);
  } catch (error) {
    logger.error('Error logging donation event:', error);
  }
}

export async function logDonationFeedback({
  client,
  guildId,
  ticketNumber,
  ticketChannelId,
  userId,
  rating = null,
  comment = null,
}) {
  await logDonationEvent({
    client,
    guildId,
    event: {
      type: 'feedback',
      ticketId: ticketChannelId,
      ticketNumber,
      userId,
      metadata: {
        rating,
        comment,
      },
    },
  });
}

function getLogChannelForEventType(config, eventType) {
  switch (eventType) {
    case 'transcript':
      return config.donationTranscriptChannelId || null;

    case 'open':
    case 'close':
    case 'delete':
    case 'claim':
    case 'unclaim':
    case 'priority':
    case 'pin':
    case 'unpin':
    case 'feedback':
      return config.donationLogsChannelId || null;

    default:
      return null;
  }
}

const DONATION_EVENT_STYLES = {
  open: { color: 0x57F287, title: 'Donation Ticket Created' },
  close: { color: 0xED4245, title: 'Donation Ticket Closed' },
  delete: { color: 0x8b0000, title: 'Donation Ticket Deleted' },
  claim: { color: 0x5865F2, title: 'Donation Ticket Claimed' },
  unclaim: { color: 0xFAA61A, title: 'Donation Ticket Unclaimed' },
  priority: { color: 0x9b59b6, title: 'Donation Priority Updated' },
  transcript: { color: 0x57F287, title: 'Donation Transcript Generated' },
  feedback: { color: 0x57F287, title: 'Donation Feedback Received' },
};

async function createDonationLogEmbed(guild, event) {
  const style = DONATION_EVENT_STYLES[event.type] || { color: 0x95a5a6, title: 'Donation Event' };
  const ticketNumber = event.ticketNumber || event.ticketId;
  const ticketRef = ticketNumber ? `#${ticketNumber}` : 'Unknown';
  const channelMention = event.ticketId ? `<#${event.ticketId}>` : null;
  const executorMention = event.executorId ? `<@${event.executorId}>` : null;
  const userMention = event.userId ? `<@${event.userId}>` : null;

  let inlineFields = [];
  let fields = [];
  let author = null;
  const footer = { text: 'TitanBot Donations' };

  switch (event.type) {
    case 'open':
      author = await resolveUserAuthor(guild.client, event.userId);
      inlineFields = [
        { name: 'Donation Ticket', value: ticketRef, inline: true },
        { name: 'Creator', value: userMention || 'Unknown', inline: true },
      ];
      if (channelMention) inlineFields.push({ name: 'Channel', value: channelMention, inline: true });
      if (event.reason) fields.push({ name: 'Details', value: String(event.reason).slice(0, 1024), inline: false });
      break;

    case 'close':
      author = await resolveUserAuthor(guild.client, event.executorId);
      inlineFields = [
        { name: 'Donation Ticket', value: ticketRef, inline: true },
        { name: 'Closed by', value: executorMention || 'Unknown', inline: true },
      ];
      if (channelMention) inlineFields.push({ name: 'Channel', value: channelMention, inline: true });
      if (event.reason) fields.push({ name: 'Reason', value: String(event.reason).slice(0, 1024), inline: false });
      break;

    case 'delete':
      author = await resolveUserAuthor(guild.client, event.executorId);
      inlineFields = [
        { name: 'Donation Ticket', value: ticketRef, inline: true },
        { name: 'Deleted by', value: executorMention || 'Unknown', inline: true },
      ];
      break;

    case 'claim':
    case 'unclaim':
      author = await resolveUserAuthor(guild.client, event.executorId);
      inlineFields = [
        { name: 'Donation Ticket', value: ticketRef, inline: true },
        {
          name: event.type === 'claim' ? 'Claimed by' : 'Unclaimed by',
          value: executorMention || 'Unknown',
          inline: true,
        },
      ];
      break;

    case 'priority': {
      const priorityEmojis = { none: '⚪', low: '🔵', medium: '🟢', high: '🟡', urgent: '🔴' };
      const priorityLabel = event.priority
        ? `${priorityEmojis[event.priority] || '⚪'} ${event.priority.charAt(0).toUpperCase()}${event.priority.slice(1)}`
        : 'Unknown';
      author = await resolveUserAuthor(guild.client, event.executorId);
      inlineFields = [
        { name: 'Donation Ticket', value: ticketRef, inline: true },
        { name: 'Priority', value: priorityLabel, inline: true },
        { name: 'Updated by', value: executorMention || 'Unknown', inline: true },
      ];
      break;
    }

    case 'feedback': {
      const rating = event.metadata?.rating ?? event.rating;
      const comment = event.metadata?.comment;
      const ratingDisplay = formatRatingStars(rating) || 'No rating';

      author = await resolveUserAuthor(guild.client, event.userId);
      inlineFields = [
        { name: 'Donation Ticket', value: ticketRef, inline: true },
        { name: 'Rating', value: ratingDisplay, inline: true },
      ];

      if (comment) {
        fields.push({ name: 'Comment', value: String(comment).slice(0, 1024), inline: false });
      }
      break;
    }

    default:
      inlineFields = [{ name: 'Donation Ticket', value: ticketRef, inline: true }];
      if (event.reason) fields.push({ name: 'Details', value: String(event.reason).slice(0, 1024), inline: false });
  }

  const titlePrefix = event.type === 'feedback' ? '⭐ ' : '💎 ';
  return buildStandardLogEmbed({
    color: style.color,
    title: `${titlePrefix}${style.title}`,
    inlineFields,
    fields,
    author,
    footer,
  });
}

export async function getDonationLoggingConfig(client, guildId) {
  const config = await getGuildConfig(client, guildId);
  return {
    enabled: !!(config.donationLogsChannelId || config.donationTranscriptChannelId),
    lifecycleChannelId: config.donationLogsChannelId || null,
    transcriptChannelId: config.donationTranscriptChannelId || null,
  };
}

export function validateLogChannel(channel, botMember) {
  if (!channel || channel.type !== ChannelType.GuildText) {
    return { valid: false, error: 'Channel must be a text channel.' };
  }

  const permissions = channel.permissionsFor(botMember);
  const missing = ['SendMessages', 'EmbedLinks'].filter((perm) => !permissions.has(perm));

  if (missing.length > 0) {
    return { valid: false, error: `Missing permissions: ${missing.join(', ')}` };
  }

  return { valid: true };
}
