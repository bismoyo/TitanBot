import {
  Events,
  EmbedBuilder,
  PermissionFlagsBits,
  ButtonStyle,
  ComponentType,
  MessageFlags,
} from 'discord.js';
import { getColor, botConfig } from '../config/bot.js';
import { getGuildConfig } from '../services/config/guildConfig.js';
import { getWelcomeConfig } from '../utils/database.js';
import { formatWelcomeMessage } from '../utils/welcome.js';
import { EVENT_TYPES } from '../services/loggingService.js';
import { resolveUsedInvite, getInviterActiveInvitesCount } from '../services/inviteTrackerService.js';
import { setBirthday as dbSetBirthday } from '../utils/database.js';
import { logger } from '../utils/logger.js';

const WELCOME_SOCIAL_LINKS = {
  welcome_link_website: {
    title: 'Website',
    url: 'https://website-kamu.com',
  },
  welcome_link_facebook: {
    title: 'Facebook',
    url: 'https://facebook.com/kamu',
  },
  welcome_link_instagram: {
    title: 'Instagram',
    url: 'https://instagram.com/kamu',
  },
};

function getServerFooterIconUrl(guild, client) {
  return (
    guild?.iconURL({ extension: 'png', size: 128 }) ||
    client?.user?.displayAvatarURL({ extension: 'png', size: 128 }) ||
    undefined
  );
}

function isValidHttpUrl(value) {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export default {
  name: Events.GuildMemberAdd,
  once: false,

  async execute(member) {
    try {
      const { guild, user } = member;
      const footerIconUrl = getServerFooterIconUrl(guild, member.client);

      const config = await getGuildConfig(member.client, guild.id);
      const welcomeConfig = await getWelcomeConfig(member.client, guild.id);
      const welcomeChannelId = welcomeConfig?.channelId;

      if (welcomeConfig?.enabled && welcomeChannelId) {
        const channel = guild.channels.cache.get(welcomeChannelId);
        const me = guild.members.me;
        const permissions = channel?.isTextBased?.() && me ? channel.permissionsFor(me) : null;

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

          const canEmbed = permissions.has(PermissionFlagsBits.EmbedLinks);

          if (!canEmbed) {
            await channel.send({
              content: messageContent || welcomeMessage,
            });
          } else {
            const bannerUrl = welcomeConfig.welcomeImage || welcomeConfig.welcomeEmbed?.image?.url;
            const containerComponents = [];

            if (isValidHttpUrl(bannerUrl)) {
              containerComponents.push({
                type: 12, // Media Gallery (Banner)
                items: [
                  {
                    media: {
                      url: bannerUrl,
                    },
                  },
                ],
              });
            }

            const joinedUnix = Math.floor((member.joinedTimestamp || Date.now()) / 1000);
            const textLines = [
              `## ${embedTitle}`,
              messageContent ? `${messageContent}\n${welcomeMessage}` : welcomeMessage,
              '',
              `**${embedFooter} • <t:${joinedUnix}:t>**`,
            ];

            containerComponents.push(
              {
                type: 10, // Text Display
                content: textLines.join('\n'),
              },
              {
                type: 14, // Separator
                divider: true,
                spacing: 1,
              },
              {
                type: ComponentType.ActionRow,
                components: [
                  {
                    type: ComponentType.Button,
                    style: ButtonStyle.Success, // Hijau
                    label: 'Website',
                    emoji: { name: '🌐' },
                    custom_id: 'welcome_link_website',
                  },
                  {
                    type: ComponentType.Button,
                    style: ButtonStyle.Primary, // Biru
                    label: 'Facebook',
                    emoji: { name: '📘' },
                    custom_id: 'welcome_link_facebook',
                  },
                  {
                    type: ComponentType.Button,
                    style: ButtonStyle.Danger, // Merah
                    label: 'Instagram',
                    emoji: { name: '📸' },
                    custom_id: 'welcome_link_instagram',
                  },
                ],
              },
            );

            const sentWelcome = await channel.send({
              flags: 1 << 15, // MessageFlags.IsComponentsV2
              components: [
                {
                  type: 17, // Container
                  components: containerComponents,
                },
              ],
            });

            const collector = sentWelcome.createMessageComponentCollector({
              componentType: ComponentType.Button,
              filter: (btn) => Object.prototype.hasOwnProperty.call(WELCOME_SOCIAL_LINKS, btn.customId),
              time: 86_400_000, // 24 jam
            });

            collector.on('collect', async (btnInteraction) => {
              const target = WELCOME_SOCIAL_LINKS[btnInteraction.customId];
              if (!target) return;

              await btnInteraction.reply({
                content: `🔗 **${target.title}:** ${target.url}`,
                flags: MessageFlags.Ephemeral,
              }).catch(() => {});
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

      const invitedByValue = inviteInfo.type === 'invite'
        ? [
            inviteInfo.inviterId ? `<@${inviteInfo.inviterId}>` : 'Unknown user',
            typeof activeInvitesCount === 'number' ? `Active Invites: ${activeInvitesCount}` : null,
          ].filter(Boolean).join('\n')
        : inviteInfo.type === 'vanity'
          ? `Vanity URL (\`${inviteInfo.code || 'Vanity'}\`)`
          : 'Unknown / Direct join';

      const inviteCodeValue = inviteInfo.code ? `\`${inviteInfo.code}\`` : '`None`';
      const createdUnix = Math.floor(user.createdTimestamp / 1000);
      const joinedUnix = Math.floor((member.joinedTimestamp || Date.now()) / 1000);
      const joinerName = user.displayName || user.globalName || user.username;

      try {
        const neatInviteEmbed = new EmbedBuilder()
          .setColor(getColor('success'))
          .setAuthor({ name: 'Member Joined via Invite' })
          .setDescription(`${user.toString()} joined the server.`)
          .setThumbnail(user.displayAvatarURL({ dynamic: true }))
          .addFields(
            {
              name: 'Joiner',
              value: `${user.toString()} (${joinerName})`,
              inline: false,
            },
            {
              name: 'Invited By',
              value: invitedByValue,
              inline: false,
            },
            {
              name: 'Invite Code',
              value: inviteCodeValue,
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
          .setFooter({
            text: `${guild.name} • Invite Log`,
            iconURL: footerIconUrl,
          })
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
            await auditChannel.send({ embeds: [neatInviteEmbed] });
          }
        } else {
          logger.debug(`No audit channel configured for ${EVENT_TYPES.MEMBER_JOIN} in guild ${guild.id}`);
        }
      } catch (error) {
        logger.debug('Error logging member join:', error);
      }

      try {
        const backupKey = `guild:${guild.id}:birthdays:left`;
        const backup = (await member.client.db.get(backupKey)) || {};
        if (backup[user.id]) {
          const { month, day } = backup[user.id];
          await dbSetBirthday(member.client, guild.id, user.id, month, day);
          delete backup[user.id];
          await member.client.db.set(backupKey, backup);
          logger.debug(`Birthday restored for user ${user.id} in guild ${guild.id}`);
        }
      } catch (error) {
        logger.debug('Error restoring birthday on member join:', error);
      }
    } catch (error) {
      logger.error('Error in guildMemberAdd event:', error);
    }
  },
};

async function handleVerification(member, guild, verificationConfig, client) {
  const { autoVerifyOnJoin } = await import('../services/verificationService.js');

  try {
    const result = await autoVerifyOnJoin(client, guild, member, verificationConfig);

    if (result.autoVerified) {
      logger.info('User auto-verified on join', {
        guildId: guild.id,
        userId: member.id,
        userTag: member.user.tag,
        roleName: result.roleName,
        criteria: result.criteria,
      });
    } else {
      logger.debug('User not auto-verified on join', {
        guildId: guild.id,
        userId: member.id,
        reason: result.reason,
      });
    }
  } catch (error) {
    logger.error('Error in auto-verification for member', {
      guildId: guild.id,
      userId: member.id,
      userTag: member.user.tag,
      error: error.message,
    });
  }
}

async function assignRoleSafely(member, role) {
  try {
    await member.roles.add(role);
  } catch (error) {
    logger.warn(`Failed to assign role ${role.id} to member ${member.id}:`, error);
  }
}
