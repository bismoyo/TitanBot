import {
  Events,
  EmbedBuilder,
  PermissionFlagsBits,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  MessageFlags,
  AttachmentBuilder,
} from 'discord.js';
import { getColor, botConfig } from '../config/bot.js';
import { getGuildConfig } from '../services/config/guildConfig.js';
import { getWelcomeConfig, setBirthday as dbSetBirthday } from '../utils/database.js';
import { formatWelcomeMessage } from '../utils/welcome.js';
import { buildWelcomeImageAttachment, resolveStoredWelcomeImage } from '../utils/welcomeImageStorage.js';
import { buildWelcomeCard, buildInviteCard } from '../utils/welcomeCard.js';
import { EVENT_TYPES } from '../services/loggingService.js';
import { resolveUsedInvite, getInviterActiveInvitesCount } from '../services/inviteTrackerService.js';
import { logger } from '../utils/logger.js';

const ROLE_SWITCH_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 jam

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

function getRoleCooldownKey(guildId, userId) {
  return `rr_cooldown:${guildId}:${userId}`;
}

async function readCooldownState(client, key) {
  const raw = await client.db?.get(key).catch(() => null);
  if (!raw) return null;

  if (typeof raw === 'object' && raw !== null) {
    const ts = Number(raw.lastSwitchAt) || 0;
    if (ts <= 0) return null;
    return {
      lastSwitchAt: ts,
      lockedRoleId: raw.lockedRoleId || null,
      lockedRoleName: raw.lockedRoleName || null,
    };
  }

  const ts = Number(raw) || 0;
  if (ts <= 0) return null;
  return {
    lastSwitchAt: ts,
    lockedRoleId: null,
    lockedRoleName: null,
  };
}

async function restoreFactionRoleOnJoin(member, client) {
  try {
    if (!member?.guild || member.user?.bot) return;

    const dbClient = client || member.client;
    const cooldownKey = getRoleCooldownKey(member.guild.id, member.id);
    const state = await readCooldownState(dbClient, cooldownKey);
    if (!state) return;

    const elapsed = Date.now() - state.lastSwitchAt;
    if (elapsed >= ROLE_SWITCH_COOLDOWN_MS) {
      await dbClient.db?.delete?.(cooldownKey).catch(() => {});
      return;
    }

    if (!state.lockedRoleId) return;

    const me = member.guild.members.me ?? await member.guild.members.fetchMe().catch(() => null);
    if (!me || !me.permissions.has(PermissionFlagsBits.ManageRoles)) {
      logger.warn(`guildMemberAdd: Missing ManageRoles permission in guild ${member.guild.id}`);
      return;
    }

    const role = member.guild.roles.cache.get(state.lockedRoleId)
      ?? await member.guild.roles.fetch(state.lockedRoleId).catch(() => null);

    if (!role || role.managed || role.position >= me.roles.highest.position) {
      logger.warn(`guildMemberAdd: Cannot restore role ${state.lockedRoleId} in guild ${member.guild.id}`);
      return;
    }

    if (!member.roles.cache.has(role.id)) {
      await member.roles.add(role, 'Restore faction role during active 24h switch cooldown');
      logger.info(`Restored role ${role.name} (${role.id}) for returning member ${member.user.tag} in guild ${member.guild.id}`);
    }
  } catch (error) {
    logger.warn('Error restoring faction role on member join:', error);
  }
}

export default {
  name: Events.GuildMemberAdd,
  once: false,

  async execute(member) {
    try {
      const { guild, user } = member;
      const footerIconUrl = getServerFooterIconUrl(guild, member.client);

      await restoreFactionRoleOnJoin(member, member.client);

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
            : `${guild.name} • Welcome`;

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
              .setFooter({
                text: embedFooter,
                iconURL: footerIconUrl,
              });

            if (showTimestamp) {
              embed.setTimestamp();
            }

            const files = [];
            const storedImagePath = welcomeConfig.welcomeImagePath || config?.welcomeImagePath || null;

            // The card puts the avatar in the middle of the welcome picture. When it
            // cannot be made (no avatar, no image, sharp error) the old embed is kept.
            const storedImage = resolveStoredWelcomeImage(guild.id, storedImagePath);
            const card = await buildWelcomeCard({
              backgroundPath: storedImage?.filePath,
              avatarUrl: user.displayAvatarURL({ extension: 'png', size: 256 }),
            });

            if (card) {
              const cardName = 'welcome-card.png';
              files.push(new AttachmentBuilder(card, { name: cardName }));
              embed.setImage(`attachment://${cardName}`);
            } else {
              embed.setThumbnail(user.displayAvatarURL());
              const localAsset = buildWelcomeImageAttachment({
                guildId: guild.id,
                storedPath: storedImagePath,
              });

              if (localAsset) {
                files.push(localAsset.attachment);
                embed.setImage(`attachment://${localAsset.fileName}`);
              } else if (
                welcomeConfig.welcomeImage &&
                !welcomeConfig.welcomeImage.includes('/ephemeral-attachments/')
              ) {
                embed.setImage(welcomeConfig.welcomeImage);
              } else if (
                welcomeConfig.welcomeEmbed?.image?.url &&
                !welcomeConfig.welcomeEmbed.image.url.includes('/ephemeral-attachments/')
              ) {
                embed.setImage(welcomeConfig.welcomeEmbed.image.url);
              }
            }

            const row = new ActionRowBuilder().addComponents(
              new ButtonBuilder()
                .setCustomId('welcome_link_website')
                .setLabel('Website')
                .setEmoji('🌐')
                .setStyle(ButtonStyle.Success),
              new ButtonBuilder()
                .setCustomId('welcome_link_facebook')
                .setLabel('Facebook')
                .setEmoji('📘')
                .setStyle(ButtonStyle.Primary),
              new ButtonBuilder()
                .setCustomId('welcome_link_instagram')
                .setLabel('Instagram')
                .setEmoji('📸')
                .setStyle(ButtonStyle.Danger),
            );

            const sentWelcome = await channel.send({
              content: messageContent,
              embeds: [embed],
              components: [row],
              files,
            });

            const collector = sentWelcome.createMessageComponentCollector({
              componentType: ComponentType.Button,
              filter: (btn) => Object.prototype.hasOwnProperty.call(WELCOME_SOCIAL_LINKS, btn.customId),
              time: 86_400_000,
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
            const inviteFiles = [];
            const inviteCard = await buildInviteCard({
              avatarUrl: user.displayAvatarURL({ extension: 'png', size: 256 }),
              avatarAnchor: { x: 0.5, y: 0.22 },
              showAvatar: false,
            });
            if (inviteCard) {
              inviteFiles.push(new AttachmentBuilder(inviteCard, { name: 'invite-card.png' }));
              neatInviteEmbed.setImage('attachment://invite-card.png');
            }

            await auditChannel.send({ embeds: [neatInviteEmbed], files: inviteFiles });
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
