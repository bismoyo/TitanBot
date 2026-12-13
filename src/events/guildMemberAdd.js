import { Events, EmbedBuilder, PermissionFlagsBits, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { getColor, botConfig } from '../config/bot.js';
import { getGuildConfig } from '../services/config/guildConfig.js';
import { getWelcomeConfig } from '../utils/database.js';
import { formatWelcomeMessage } from '../utils/welcome.js';
import { EVENT_TYPES } from '../services/loggingService.js';
import { resolveUsedInvite, getInviterActiveInvitesCount } from '../services/inviteTrackerService.js';
import { getServerCounters, updateCounter } from '../services/serverstatsService.js';
import { setBirthday as dbSetBirthday } from '../utils/database.js';
import { logger } from '../utils/logger.js';

export default {
  name: Events.GuildMemberAdd,
  once: false,

  async execute(member) {
    try {
      const { guild, user } = member;

      const config = await getGuildConfig(member.client, guild.id);
      const welcomeConfig = await getWelcomeConfig(member.client, guild.id);
      const welcomeChannelId = welcomeConfig?.channelId;

      if (welcomeConfig?.enabled && welcomeChannelId) {
        const channel = guild.channels.cache.get(welcomeChannelId);
        const me = guild.members.me;
        const permissions = channel?.isTextBased?.() && me ? channel.permissionsFor(me) : null;
        // Skip only the welcome message if permissions are missing; the rest of the
        // join pipeline (auto-role, verification, logging, counters) must still run.
        if (permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
          const formatData = { user, guild, member };
          const welcomeMessage = formatWelcomeMessage(
            welcomeConfig.welcomeMessage || welcomeConfig.welcomeEmbed?.description || botConfig.welcome?.defaultWelcomeMessage || 'Welcome {user} to {server}!',
            formatData,
          );

          const messageContent = welcomeConfig.welcomePing ? user.toString() : null;

          const embedTitle = formatWelcomeMessage(
            welcomeConfig.welcomeEmbed?.title || 'Welcome To RF Online : Absolute Zero',
            formatData,
          );
          const rawFooter = typeof welcomeConfig.welcomeEmbed?.footer === 'string'
            ? welcomeConfig.welcomeEmbed.footer
            : welcomeConfig.welcomeEmbed?.footer?.text;

          const embedFooter = rawFooter
            ? formatWelcomeMessage(rawFooter, formatData)
            : `${guild.name} • Automatic Welcome`;

          const showTimestamp = welcomeConfig.welcomeEmbed?.timestamp ?? true;
          const canEmbed = permissions.has(PermissionFlagsBits.EmbedLinks);

          if (!canEmbed) {
            await channel.send({
              content: messageContent || welcomeMessage,
            });
          } else {
            const embed = new EmbedBuilder()
              .setColor(welcomeConfig.welcomeEmbed?.color || getColor('success'))
              .setTitle(embedTitle)
              .setDescription(welcomeMessage)
              .setThumbnail(user.displayAvatarURL())
              .setFooter({ text: embedFooter });

            if (showTimestamp) {
              embed.setTimestamp();
            }

            if (welcomeConfig.welcomeImage) {
              embed.setImage(welcomeConfig.welcomeImage);
            } else if (welcomeConfig.welcomeEmbed?.image?.url) {
              embed.setImage(welcomeConfig.welcomeEmbed.image.url);
            }

            const row = new ActionRowBuilder().addComponents(
              new ButtonBuilder()
                .setLabel('Website')
                .setURL('https://website-kamu.com')
                .setStyle(ButtonStyle.Link),
              new ButtonBuilder()
                .setLabel('Facebook')
                .setURL('https://facebook.com/kamu')
                .setStyle(ButtonStyle.Link),
              new ButtonBuilder()
                .setLabel('Instagram')
                .setURL('https://instagram.com/kamu')
                .setStyle(ButtonStyle.Link),
            );

            await channel.send({
              content: messageContent,
              embeds: [embed],
              components: [row],
            });
          }
        }
      }

      if (welcomeConfig?.roleIds && welcomeConfig.roleIds.length > 0) {
        const delay = welcomeConfig.autoRoleDelay || 0;
        const singleRoleId = welcomeConfig.roleIds[0];

        if (delay > 0) {
          const timeout = setTimeout(async () => {
            const role = guild.roles.cache.get(singleRoleId);
            if (role) {
              await assignRoleSafely(member, role);
            }
          }, delay * 1000);
          if (typeof timeout.unref === 'function') {
            timeout.unref();
          }
        } else {
          const role = guild.roles.cache.get(singleRoleId);
          if (role) {
            await assignRoleSafely(member, role);
          }
        }
      }

      if (config?.verification?.enabled || config?.verification?.autoVerify?.enabled) {
        await handleVerification(member, guild, config.verification, member.client);
      }

      const inviteInfo = await resolveUsedInvite(member);
      const activeInvitesCount = inviteInfo.inviterId
        ? getInviterActiveInvitesCount(guild.id, inviteInfo.inviterId)
        : null;

      const invitedByFieldValue = inviteInfo.type === 'invite'
        ? [
            inviteInfo.inviterId ? `<@${inviteInfo.inviterId}>` : 'Unknown user',
            typeof activeInvitesCount === 'number' ? `Active Invites: ${activeInvitesCount}` : null,
          ].filter(Boolean).join('\n')
        : inviteInfo.type === 'vanity'
          ? 'Vanity URL'
          : 'Unknown / Direct join';

      const inviteCodeFieldValue = inviteInfo.code
        ? `\`${inviteInfo.code}\``
        : '`None`';

      const createdUnix = Math.floor(user.createdTimestamp / 1000);
      const joinedUnix = Math.floor((member.joinedTimestamp || Date.now()) / 1000);

      try {
        const customInviteEmbed = new EmbedBuilder()
          .setColor(getColor('success'))
          .setAuthor({ name: 'Member Joined via Invite' })
          .setDescription(`${user.toString()} joined the server.`)
          .setThumbnail(user.displayAvatarURL({ dynamic: true }))
          .addFields(
            {
              name: 'Joiner',
              value: `${user.toString()} (${user.username})\nID: ${user.id}`,
              inline: false,
            },
            {
              name: 'Invited By',
              value: invitedByFieldValue,
              inline: false,
            },
            {
              name: 'Invite Code',
              value: inviteCodeFieldValue,
              inline: false,
            },
            {
              name: 'Account Created',
              value: `<t:${createdUnix}:R> (<t:${createdUnix}:D>)`,
              inline: false,
            },
            {
              name: 'Joined Server',
              value: `<t:${joinedUnix}:R> (<t:${joinedUnix}:D>)`,
              inline: false,
            },
            {
              name: 'Member Count',
              value: `${guild.memberCount}`,
              inline: false,
            },
          )
          .setFooter({ text: `${guild.name} • Invite Log` })
          .setTimestamp();

        const auditChannelId =
          config?.logging?.channels?.audit ||
          config?.logging?.channelId ||
          config?.auditLogChannelId;

        if (auditChannelId) {
          const auditChannel =
            guild.channels.cache.get(auditChannelId) ??
            await guild.channels.fetch(auditChannelId).catch(() => null);
          const me = guild.members.me;
          const perms = auditChannel?.isTextBased?.() && me
            ? auditChannel.permissionsFor(me)
            : null;

          if (perms?.has([
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.EmbedLinks,
          ])) {
            await auditChannel.send({ embeds: [customInviteEmbed] });
          }
        } else {
          logger.debug(`No audit channel configured for ${EVENT_TYPES.MEMBER_JOIN} in guild ${guild.id}`);
        }
      } catch (error) {
        logger.debug('Error logging member join:', error);
      }

      try {
        const counters = await getServerCounters(member.client, guild.id);
        for (const counter of counters) {
          if (counter && counter.type && counter.channelId && counter.enabled !== false) {
            await updateCounter(member.client, guild, counter);
          }
        }
      } catch (error) {
        logger.debug('Error updating counters on member join:', error);
