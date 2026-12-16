import { Events, AuditLogEvent } from 'discord.js';
import { logEvent, EVENT_TYPES } from '../services/loggingService.js';
import { logger } from '../utils/logger.js';
import { getReactionRoleMessage, deleteReactionRoleMessage } from '../services/reactionRoleService.js';
import { formatLogLine } from '../utils/logging/logEmbeds.js';
import { containsForbiddenChatContent } from '../services/aiService.js';

const MAX_LOGGED_MESSAGE_CONTENT_LENGTH = 1024;
const BOT_DELETE_AUDIT_WINDOW_MS = 5000;

function shouldSkipMessageDeleteLog(message) {
  if (!message || !message.guild) return true;
  if (message.author?.bot) return true;
  if (!message.content || !message.content.trim()) return true;
  if (message.content.trim().startsWith('/')) return true;
  if (containsForbiddenChatContent(message.content).blocked) return true;
  return false;
}

async function wasDeletedByBot(message) {
  const botId = message.client?.user?.id;
  if (!botId || !message.guild?.members?.me?.permissions?.has('ViewAuditLog')) {
    return false;
  }

  try {
    const auditLogs = await message.guild.fetchAuditLogs({
      type: AuditLogEvent.MessageDelete,
      limit: 5,
    });
    const now = Date.now();
    const matchedEntry = auditLogs.entries.find((entry) => {
      if (!entry || entry.executor?.id !== botId) return false;
      if (now - entry.createdTimestamp > BOT_DELETE_AUDIT_WINDOW_MS) return false;
      if (message.channelId && entry.extra?.channel?.id && entry.extra.channel.id !== message.channelId) {
        return false;
      }
      if (message.author?.id && entry.target?.id && entry.target.id !== message.author.id) {
        return false;
      }
      return true;
    });

    return Boolean(matchedEntry);
  } catch {
    return false;
  }
}

export default {
  name: Events.MessageDelete,
  once: false,

  async execute(message) {
    try {
      if (!message.guild) return;

      try {
        const reactionRoleData = await getReactionRoleMessage(message.client, message.guild.id, message.id);
        if (reactionRoleData) {
          await deleteReactionRoleMessage(message.client, message.guild.id, message.id);
          logger.info(`Cleaned up reaction role database entry for manually deleted message ${message.id} in guild ${message.guild.id}`);
        }
      } catch (reactionRoleCleanupError) {
        logger.warn(`Failed to clean up reaction role data for deleted message ${message.id}:`, reactionRoleCleanupError);
      }

      if (shouldSkipMessageDeleteLog(message)) return;
      if (await wasDeletedByBot(message)) return;

      const metaLines = [
        formatLogLine('Channel', message.channel ? `${message.channel.name} ${message.channel.toString()}` : 'Unknown'),
        formatLogLine('Message ID', `\`${message.id}\``),
        formatLogLine('Message author', message.author ? message.author.toString() : 'Unknown'),
        formatLogLine('Message created', `<t:${Math.floor(message.createdTimestamp / 1000)}:R>`),
      ];

      let messageBody = null;
      if (message.content) {
        messageBody = message.content.length > MAX_LOGGED_MESSAGE_CONTENT_LENGTH
          ? `${message.content.substring(0, MAX_LOGGED_MESSAGE_CONTENT_LENGTH - 3)}...`
          : message.content;
      }

      if (message.attachments?.size > 0) {
        metaLines.push(formatLogLine('Attachments', String(message.attachments.size)));
      }

      await logEvent({
        client: message.client,
        guildId: message.guild.id,
        eventType: EVENT_TYPES.MESSAGE_DELETE,
        data: {
          title: 'Message deleted',
          lines: metaLines,
          quoted: true,
          section: messageBody ? { title: 'Message', body: messageBody || '*(empty message)*' } : null,
          userId: message.author?.id,
          channelId: message.channel.id,
        }
      });

    } catch (error) {
      logger.error('Error in messageDelete event:', error);
    }
  }
};
