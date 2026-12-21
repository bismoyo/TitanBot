import { Events, EmbedBuilder, PermissionFlagsBits, AttachmentBuilder } from 'discord.js';
import { getColor, botConfig } from '../config/bot.js';
import { getWelcomeConfig, getUserApplications, deleteApplication } from '../utils/database.js';
import { formatWelcomeMessage } from '../utils/welcome.js';
import { resolveStoredWelcomeImage } from '../utils/welcomeImageStorage.js';
import { buildGoodbyeCard } from '../utils/welcomeCard.js';
import { getServerCounters, updateCounter } from '../services/serverstatsService.js';
import { getGuildBirthdays, deleteBirthday } from '../utils/database.js';
import { deleteUserLevelData } from '../services/leveling/leveling.js';
import { logger } from '../utils/logger.js';

function getServerFooterIconUrl(guild, client) {
  return (
    guild?.iconURL({ extension: 'png', size: 128 }) ||
    client?.user?.displayAvatarURL({ extension: 'png', size: 128 }) ||
    undefined
  );
}

export default {
  name: Events.GuildMemberRemove,
  once: false,

  async execute(member) {
    try {
      const { guild, user } = member;
      const footerIconUrl = getServerFooterIconUrl(guild, member.client);

      const welcomeConfig = await getWelcomeConfig(member.client, guild.id);

      const goodbyeChannelId = welcomeConfig?.goodbyeChannelId;

      if (welcomeConfig?.goodbyeEnabled && goodbyeChannelId) {
        const channel = guild.channels.cache.get(goodbyeChannelId);
        if (channel?.isTextBased?.()) {
          const me = guild.members.me;
          const permissions = me ? channel.permissionsFor(me) : null;
          if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
            return;
          }

          const formatData = { user, guild, member };
          const goodbyeMessage = formatWelcomeMessage(
            welcomeConfig.leaveMessage || welcomeConfig.leaveEmbed?.description || botConfig.welcome?.defaultGoodbyeMessage || '{user} has left the server.',
            formatData,
          );

          const embedTitle = formatWelcomeMessage(
            welcomeConfig.leaveEmbed?.title || 'Goodbye, See you next time',
            formatData,
          );

          const rawLeaveFooter = typeof welcomeConfig.leaveEmbed?.footer === 'string'
            ? welcomeConfig.leaveEmbed.footer
            : welcomeConfig.leaveEmbed?.footer?.text;

          const embedFooter = rawLeaveFooter
            ? formatWelcomeMessage(rawLeaveFooter, formatData)
            : `${guild.name} • Goodbye`;

          const showLeaveTimestamp = welcomeConfig.leaveEmbed?.timestamp ?? true;

          const canEmbed = permissions.has(PermissionFlagsBits.EmbedLinks);

          if (!canEmbed) {
            await channel.send({
              content: welcomeConfig?.goodbyePing ? `<@${user.id}> ${goodbyeMessage}` : goodbyeMessage,
              allowedMentions: welcomeConfig?.goodbyePing ? { users: [user.id] } : { parse: [] },
            });
          } else {
            const embed = new EmbedBuilder()
              .setTitle(embedTitle)
              .setDescription(goodbyeMessage)
              .setColor(welcomeConfig.leaveEmbed?.color || getColor('error'))
              .setFooter({
                text: embedFooter,
                iconURL: footerIconUrl,
              });

            if (showLeaveTimestamp) {
              embed.setTimestamp();
            }

            const files = [];
            const storedImage = resolveStoredWelcomeImage(guild.id, welcomeConfig.goodbyeImagePath || null);
            const card = await buildGoodbyeCard({
              backgroundPath: storedImage?.filePath,
              avatarUrl: user.displayAvatarURL({ extension: 'png', size: 256 }),
            });

            if (card) {
              files.push(new AttachmentBuilder(card, { name: 'goodbye-card.png' }));
              embed.setImage('attachment://goodbye-card.png');
            } else {
              embed.setThumbnail(user.displayAvatarURL());
              if (typeof welcomeConfig.leaveEmbed?.image === 'string') {
                embed.setImage(welcomeConfig.leaveEmbed.image);
              } else if (welcomeConfig.leaveEmbed?.image?.url) {
                embed.setImage(welcomeConfig.leaveEmbed.image.url);
              }
            }

            await channel.send({
              content: welcomeConfig?.goodbyePing ? `<@${user.id}>` : undefined,
              allowedMentions: welcomeConfig?.goodbyePing ? { users: [user.id] } : { parse: [] },
              embeds: [embed],
              files,
            });
          }
        }
      }

      try {
        const counters = await getServerCounters(member.client, guild.id);
        for (const counter of counters) {
          if (counter && counter.type && counter.channelId && counter.enabled !== false) {
            await updateCounter(member.client, guild, counter);
          }
        }
      } catch (error) {
        logger.debug('Error updating counters on member leave:', error);
      }

      try {
        const birthdays = await getGuildBirthdays(member.client, guild.id);
        if (birthdays[user.id]) {
          const backupKey = `guild:${guild.id}:birthdays:left`;
          const backup = (await member.client.db.get(backupKey)) || {};
          backup[user.id] = birthdays[user.id];
          await member.client.db.set(backupKey, backup);
          await deleteBirthday(member.client, guild.id, user.id);
          logger.debug(`Birthday backed up and removed for user ${user.id} in guild ${guild.id}`);
        }
      } catch (error) {
        logger.debug('Error handling birthday on member leave:', error);
      }

      try {
        const userApplications = await getUserApplications(member.client, guild.id, user.id);
        if (userApplications && userApplications.length > 0) {
          for (const app of userApplications) {
            await deleteApplication(member.client, guild.id, app.id, user.id);
          }
          logger.debug(`Removed ${userApplications.length} applications for user ${user.id} in guild ${guild.id}`);
        }
      } catch (error) {
        logger.debug('Error handling applications on member leave:', error);
      }

      try {
        await deleteUserLevelData(member.client, guild.id, user.id);
        logger.debug(`Removed leveling data for user ${user.id} in guild ${guild.id}`);
      } catch (error) {
        logger.debug('Error handling leveling data on member leave:', error);
      }
    } catch (error) {
      logger.error('Error in guildMemberRemove event:', error);
    }
  },
};
