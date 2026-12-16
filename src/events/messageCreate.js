import { Events } from 'discord.js';
import { logger } from '../utils/logger.js';
import { getLevelingConfig, getUserLevelData } from '../services/leveling/leveling.js';
import { addXp } from '../services/leveling/xpSystem.js';
import { checkRateLimit } from '../utils/rateLimiter.js';
import { parsePrefixCommand } from '../utils/prefixParser.js';
import { supportsPrefixExecution, executePrefixCommand, resolvePrefixAccessKey } from '../utils/messageAdapter.js';
import { resolveCommandAlias, resolveSubcommandAlias } from '../config/commands/commandAliases.js';
import { getPrefixRestriction } from '../config/commands/prefixRestrictions.js';
import { getGuildConfig } from '../services/config/guildConfig.js';
import { getCommandPrefix, getBotMessage, isBotOwner, isCommandCategoryEnabled, isMaintenanceMode } from '../config/bot.js';
import { enforceAbuseProtection, formatCooldownDuration } from '../utils/abuseProtection.js';
import { createEmbed } from '../utils/embeds.js';
import { isCommandEnabled } from '../services/commandAccessService.js';
import {
  getCountingGameConfig,
  saveCountingGameConfig,
  isValidCountingMessage,
  recordCorrectCount,
} from '../services/countingGameService.js';
import { getTicketData, getDonationTicketData } from '../utils/database.js';
import {
  generateTicketFollowUpReply,
  generateChannelChatReply,
  getConfiguredAiChannelIds,
} from '../services/aiService.js';

const MESSAGE_XP_RATE_LIMIT_ATTEMPTS = 12;
const MESSAGE_XP_RATE_LIMIT_WINDOW_MS = 10000;
const PUBLIC_AI_RATE_LIMIT_ATTEMPTS = 1;
const PUBLIC_AI_RATE_LIMIT_WINDOW_MS = 25000; // Cooldown 25 detik per user di channel publik
const PUBLIC_AI_AUTO_DELETE_MS = 25000; // Auto-delete 25 detik di Global Chat / channel non-FAQ

export default {
  name: Events.MessageCreate,
  async execute(message, client) {
    try {
      if (message.author.bot || !message.guild) return;

      logger.debug(`Message received from ${message.author.tag}: ${message.content}`);

      const countingProcessed = await handleCountingGame(message, client);
      if (countingProcessed) {
        return;
      }

      const prefixHandled = await handlePrefixCommand(message, client);
      if (!prefixHandled) {
        const ticketAiHandled = await handleTicketAiFollowUp(message);
        if (!ticketAiHandled) {
          await handlePublicChannelAi(message, client);
        }
      }

      await handleLeveling(message, client);
    } catch (error) {
      logger.error('Error in messageCreate event:', error);
    }
  }
};

async function handleTicketAiFollowUp(message) {
  try {
    if (!message.content || message.content.trim().length === 0) {
      return false;
    }

    const ticketData = await getTicketData(message.guild.id, message.channel.id).catch(() => null);
    if (!ticketData || ticketData.status !== 'open') {
      return false;
    }

    if (ticketData.claimedBy || ticketData.claimerId || ticketData.claimed || message.author.id !== ticketData.userId) {
      return true;
    }

    await message.channel.sendTyping().catch(() => {});

    const aiFollowUp = await generateTicketFollowUpReply({
      channel: message.channel,
      ticketData,
      message,
    });

    if (!aiFollowUp) {
      return true;
    }

    const aiEmbed = createEmbed({
      title: '🤖 AI Support Assistant',
      description: aiFollowUp,
      color: 0x3498db,
    })
      .setFooter({
        text: message.guild.name || 'RF Online : Absolute Zero',
        iconURL: message.guild.iconURL() || undefined,
      })
      .setTimestamp();

    await message.reply({
      embeds: [aiEmbed],
      allowedMentions: { repliedUser: false },
    }).catch((err) => {
      logger.error(`Failed to send ticket AI reply in #${message.channel.name}: ${err.message}`);
    });

    return true;
  } catch (error) {
    logger.error('Error handling ticket AI follow-up:', error);
    return false;
  }
}

async function handlePublicChannelAi(message, client) {
  try {
    const aiChannelIds = getConfiguredAiChannelIds();
    const isDedicatedAiChannel = aiChannelIds.has(message.channel.id);

    const botId = client.user?.id;
    const botMember = message.guild.members.me || await message.guild.members.fetchMe().catch(() => null);
    const botRoleId = botMember?.roles?.botRole?.id || null;

    const isUserMention = Boolean(
      botId &&
      !message.mentions.everyone &&
      message.mentions.users?.has(botId)
    );
    const isBotRoleMention = Boolean(
      botRoleId &&
      !message.mentions.everyone &&
      message.mentions.roles?.has(botRoleId)
    );
    const isDirectMention = isUserMention || isBotRoleMention;

    let isReplyToBot = false;
    if (!isDedicatedAiChannel && !isDirectMention && message.reference?.messageId && botId) {
      const refMsg = await message.channel.messages.fetch(message.reference.messageId).catch(() => null);
      isReplyToBot = refMsg?.author?.id === botId;
    }

    if (!isDedicatedAiChannel && !isDirectMention && !isReplyToBot) {
      return false;
    }

    if (!message.content || message.content.trim().length === 0) {
      logger.warn(
        `Public AI triggered in #${message.channel.name} by ${message.author.tag}, but message.content is empty.`
      );
      return false;
    }

    // Jangan pernah merespons di dalam channel donation ticket
    const donationTicket = await getDonationTicketData(message.guild.id, message.channel.id).catch(() => null);
    if (donationTicket) {
      return false;
    }

    let cleanQuestion = message.content;
    if (botId) {
      cleanQuestion = cleanQuestion.replace(new RegExp(`<@!?${botId}>`, 'g'), '');
    }
    if (botRoleId) {
      cleanQuestion = cleanQuestion.replace(new RegExp(`<@&${botRoleId}>`, 'g'), '');
    }
    cleanQuestion = cleanQuestion.trim();

    if (!cleanQuestion) {
      logger.info(`Public AI skipped in #${message.channel.name}: empty question after removing mention.`);
      return false;
    }

    const rateLimitKey = `public-ai:${message.guild.id}:${message.author.id}`;
    const canAsk = await checkRateLimit(rateLimitKey, PUBLIC_AI_RATE_LIMIT_ATTEMPTS, PUBLIC_AI_RATE_LIMIT_WINDOW_MS);
    if (!canAsk) {
      logger.info(`Public AI cooldown active for ${message.author.tag} in #${message.channel.name}`);
      return false;
    }

    logger.info(`Public AI generating reply in #${message.channel.name} for ${message.author.tag}: "${cleanQuestion.slice(0, 80)}"`);
    await message.channel.sendTyping().catch(() => {});

    const aiReply = await generateChannelChatReply({
      message,
      cleanQuestion,
      isDedicatedAiChannel,
    });

    if (!aiReply) {
      return false;
    }

    const guildName = message.guild.name || 'RF Online : Absolute Zero';
    const deleteAtSeconds = Math.floor((Date.now() + PUBLIC_AI_AUTO_DELETE_MS) / 1000);
    const embedDescription = isDedicatedAiChannel
      ? aiReply
      : `${aiReply}\n\n⏳ *Pesan ini akan ditutup otomatis <t:${deleteAtSeconds}:R>.*`;

    const aiEmbed = createEmbed({
      title: isDedicatedAiChannel ? '🤖 AI FAQ & Server Assistant' : '🤖 Absolute Zero AI',
      description: embedDescription,
      color: 0x3498db,
    })
      .setFooter({
        text: guildName,
        iconURL: message.guild.iconURL() || undefined,
      })
      .setTimestamp();

    const sentReply = await message.reply({
      embeds: [aiEmbed],
      allowedMentions: { repliedUser: false },
    }).catch((err) => {
      logger.error(`Failed to send public AI reply in #${message.channel.name}: ${err.message}`);
      return null;
    });

    // Auto-delete 25 detik khusus di Global Chat / channel publik biasa (permanen di channel FAQ/tiket)
    if (sentReply && !isDedicatedAiChannel) {
      setTimeout(() => {
        sentReply.delete().catch(() => {});
      }, PUBLIC_AI_AUTO_DELETE_MS);
    }

    return true;
  } catch (error) {
    logger.error('Error handling public channel AI:', error);
    return false;
  }
}

async function handlePrefixCommand(message, client) {
  try {
    const guildConfig = await getGuildConfig(client, message.guild.id);
    const prefix = guildConfig?.prefix || getCommandPrefix();
    const parsed = parsePrefixCommand(message.content, prefix);
    
    if (!parsed) {
      return false; 
    }

    let { commandName, args } = parsed;
    const musicPrefixShortcut = commandName.toLowerCase();
    const MUSIC_PREFIX_SHORTCUTS = new Set(['leave', 'pause', 'resume', 'skip', 'stop', 'volume']);
    if (MUSIC_PREFIX_SHORTCUTS.has(musicPrefixShortcut)) {
      commandName = 'music';
      args = [musicPrefixShortcut, ...args];
    }

    logger.info(`Prefix command detected: ${commandName}, args: ${args.join(', ')}`);

    const resolvedCommandName = resolveCommandAlias(commandName);
    logger.info(`Resolved command name: ${resolvedCommandName}`);
    const command = client.commands.get(resolvedCommandName);

    if (!command) {
      logger.warn(`Command not found: ${resolvedCommandName}`);
      return false; 
    }

    if (isMaintenanceMode() && !isBotOwner(message.author.id)) {
      await message.channel.send({
        embeds: [createEmbed({
          title: 'Maintenance Mode',
          description: getBotMessage('maintenanceMode'),
          color: 'warning',
        })],
      }).catch(() => {});
      return true;
    }

    if (!isCommandCategoryEnabled(command.category)) {
      await message.channel.send({
        embeds: [createEmbed({
          title: 'Feature Disabled',
          description: getBotMessage('commandDisabled'),
          color: 'error',
        })],
      }).catch(() => {});
      return true;
    }

    const restriction = getPrefixRestriction(command, args, resolveSubcommandAlias);
    if (!supportsPrefixExecution(command) || restriction.blocked) {
      if (restriction.blocked && restriction.reason) {
        const embed = createEmbed({
          title: 'Slash Command Only',
          description: `${restriction.reason}\nUse \`/${resolvedCommandName}\` instead.`,
          color: 'info',
        });
        await message.channel.send({ embeds: [embed] }).catch(() => {});
      }
      return true;
    }

    if (!(await isCommandEnabled(client, message.guild.id, resolvePrefixAccessKey(command.data, args), command.category))) {
      const embed = createEmbed({
        title: 'Command Disabled',
        description: 'This command has been disabled for this server.',
        color: 'error',
      });
      await message.channel.send({ embeds: [embed] }).catch(() => {});
      return true;
    }

    const mockInteractionForProtection = {
      guildId: message.guild.id,
      user: message.author,
    };
    const abuseProtection = await enforceAbuseProtection(
      mockInteractionForProtection,
      command,
      resolvedCommandName,
    );
    if (!abuseProtection.allowed) {
      const formattedCooldown = formatCooldownDuration(abuseProtection.remainingMs);
      const embed = createEmbed({
        title: 'Command Cooldown',
        description: `This command is on cooldown. Please wait ${formattedCooldown} before trying again.`,
        color: 'error',
      });
      await message.channel.send({ embeds: [embed] }).catch(() => {});
      return true;
    }

    logger.info(`Executing prefix command: ${prefix}${commandName} (resolved to ${resolvedCommandName}) by ${message.author.tag}`);
    
    await executePrefixCommand(command, message, args, client, prefix, guildConfig);
    return true;
  } catch (error) {
    logger.error('Error handling prefix command:', error);
    return false;
  }
}

async function handleCountingGame(message, client) {
  try {
    const config = await getCountingGameConfig(client, message.guild.id);
    if (!config.enabled || !config.channelId || message.channel.id !== config.channelId) {
      return false;
    }

    const content = message.content.trim();
    const validCount = isValidCountingMessage(content, config);
    const invalidAttempt = !validCount || message.author.id === config.lastUserId;

    if (invalidAttempt) {
      await message.delete().catch(() => {});
      await saveCountingGameConfig(client, message.guild.id, {
        ...config,
        nextNumber: 1,
        lastUserId: null,
        currentStreak: 0,
      });

      const failureMessage = await message.channel.send(`❌ Count broken by <@${message.author.id}>. The sequence has been reset to **1**.`);
      setTimeout(() => {
        failureMessage.delete().catch(() => {});
      }, 10000);

      return true;
    }

    await recordCorrectCount(client, message.guild.id, message.author.id);
    return true;
  } catch (error) {
    logger.error('Error handling counting game:', error);
    return false;
  }
}

async function handleLeveling(message, client) {
  try {
    const rateLimitKey = `xp-event:${message.guild.id}:${message.author.id}`;
    const canProcess = await checkRateLimit(rateLimitKey, MESSAGE_XP_RATE_LIMIT_ATTEMPTS, MESSAGE_XP_RATE_LIMIT_WINDOW_MS);
    if (!canProcess) {
      return;
    }

    const levelingConfig = await getLevelingConfig(client, message.guild.id);

    if (!levelingConfig?.enabled) {
      return;
    }

    if (levelingConfig.ignoredChannels?.includes(message.channel.id)) {
      return;
    }

    const member =
      message.member ||
      (await message.guild.members.fetch(message.author.id).catch(() => null));
    if (!member) {
      return;
    }

    if (levelingConfig.ignoredRoles?.length > 0) {
      if (member.roles.cache.some(role => levelingConfig.ignoredRoles.includes(role.id))) {
        return;
      }
    }

    if (levelingConfig.blacklistedUsers?.includes(message.author.id)) {
      return;
    }

    if (!message.content || message.content.trim().length === 0) {
      return;
    }

    const userData = await getUserLevelData(client, message.guild.id, message.author.id);

    const cooldownSeconds = levelingConfig.xpCooldown ?? 60;
    const now = Date.now();
    const timeSinceLastMessage = now - (userData.lastMessage || 0);

    if (timeSinceLastMessage < cooldownSeconds * 1000) {
      return;
    }

    const minXP = levelingConfig.xpRange?.min ?? levelingConfig.xpPerMessage?.min ?? 15;
    const maxXP = levelingConfig.xpRange?.max ?? levelingConfig.xpPerMessage?.max ?? 25;

    const safeMinXP = Math.max(1, minXP);
    const safeMaxXP = Math.max(safeMinXP, maxXP);

    const xpToGive = Math.floor(Math.random() * (safeMaxXP - safeMinXP + 1)) + safeMinXP;

    let finalXP = xpToGive;
    if (levelingConfig.xpMultiplier && levelingConfig.xpMultiplier > 1) {
      finalXP = Math.floor(finalXP * levelingConfig.xpMultiplier);
    }

    const result = await addXp(client, message.guild, member, finalXP);

    if (result?.leveledUp) {
      logger.info(
        `${message.author.tag} leveled up to level ${result.level} in ${message.guild.name}`
      );
    }
  } catch (error) {
    logger.error('Error handling leveling for message:', error);
  }
}
