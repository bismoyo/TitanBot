// xpSystem.js

import { EmbedBuilder } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { getLevelingConfig, getXpForLevel, getUserLevelData, saveUserLevelData } from './leveling.js';
import { Mutex } from '../../utils/mutex.js';
import { wrapServiceBoundary } from '../../utils/errorHandler.js';

// Ganti <:nama:id> di bawah ini sesuai custom emoji di server Discord kamu
const CUSTOM_EMOJIS = {
  levelUp: '<:levelup:123456789012345678>',
  congrats: '<:congrats:123456789012345678>',
  member: '<:member:123456789012345678>',
  level: '<:level:123456789012345678>',
  role: '<:role:123456789012345678>',
  xpEarned: '<:xpearned:123456789012345678>',
  currentXp: '<:currentxp:123456789012345678>',
  xpSource: '<:xpsource:123456789012345678>',
  chat: '<:chat:123456789012345678>',
  progress: '<:progress:123456789012345678>',
  barFill: '<:barfill:123456789012345678>',
  barEmpty: '<:barempty:123456789012345678>',
};

function buildProgressBar(current, needed, length = 10) {
  const safeNeeded = Math.max(1, Number(needed) || 1);
  const ratio = Math.max(0, Math.min(1, (Number(current) || 0) / safeNeeded));
  const filled = Math.round(ratio * length);
  const empty = Math.max(0, length - filled);
  const percent = Math.floor(ratio * 100);
  const bar = `${CUSTOM_EMOJIS.barFill.repeat(filled)}${CUSTOM_EMOJIS.barEmpty.repeat(empty)}`;
  return `${bar} **${percent}%**`;
}

function resolveRewardRoleText(guild, member, roleRewards, currentLevel) {
  if (!roleRewards || typeof roleRewards !== 'object') return '`None`';

  if (roleRewards[currentLevel]) {
    const exactRole = guild.roles.cache.get(roleRewards[currentLevel]);
    if (exactRole) return exactRole.toString();
  }

  const eligibleLevels = Object.keys(roleRewards)
    .map((lvl) => Number(lvl))
    .filter((lvl) => !Number.isNaN(lvl) && lvl <= currentLevel)
    .sort((a, b) => b - a);

  for (const lvl of eligibleLevels) {
    const role = guild.roles.cache.get(roleRewards[lvl]);
    if (role && member.roles.cache.has(role.id)) {
      return role.toString();
    }
  }

  return '`None`';
}

/**
 * Award XP to a member. Returns null when XP is skipped (disabled/invalid amount).
 * Throws on storage or unexpected failures.
 */
export const addXp = wrapServiceBoundary(async function addXp(client, guild, member, xpToAdd) {
  const lockKey = `leveling:${guild.id}:${member.user.id}`;
  return await Mutex.runExclusive(lockKey, async () => {
    if (!xpToAdd || xpToAdd <= 0) {
      return null;
    }

    const config = await getLevelingConfig(client, guild.id);

    if (!config.enabled) {
      return null;
    }

    const levelData = await getUserLevelData(client, guild.id, member.user.id);

    levelData.xp += xpToAdd;
    levelData.totalXp += xpToAdd;
    levelData.lastMessage = Date.now();

    let xpNeededForNextLevel = getXpForLevel(levelData.level);
    let didLevelUp = false;
    let totalXpEarnedInCall = 0;

    while (levelData.xp >= xpNeededForNextLevel && levelData.level < 1000) {
      levelData.xp -= xpNeededForNextLevel;
      levelData.level += 1;
      didLevelUp = true;
      totalXpEarnedInCall += xpToAdd;
      xpNeededForNextLevel = getXpForLevel(levelData.level);

      logger.info(`🎉 ${member.user.tag} leveled up to level ${levelData.level} in ${guild.name}`);

      if (config.roleRewards && config.roleRewards[levelData.level]) {
        await awardRoleReward(guild, member, config.roleRewards[levelData.level], levelData.level);
      }
    }

    if (didLevelUp && config.announceLevelUp) {
      await sendLevelUpAnnouncement(guild, member, levelData, config, {
        xpEarned: totalXpEarnedInCall || xpToAdd,
        xpNeeded: xpNeededForNextLevel,
      });
    }

    await saveUserLevelData(client, guild.id, member.user.id, levelData);

    return {
      level: levelData.level,
      xp: levelData.xp,
      totalXp: levelData.totalXp,
      xpNeeded: getXpForLevel(levelData.level + 1),
      leveledUp: didLevelUp,
    };
  });
}, {
  service: 'xpSystem',
  operation: 'addXp',
  userMessage: 'Failed to award XP. Please try again.',
});

async function awardRoleReward(guild, member, roleId, level) {
  try {
    const role = guild.roles.cache.get(roleId);

    if (!role) {
      logger.warn(`Role ${roleId} not found for level ${level} reward in guild ${guild.id}`);
      return;
    }

    if (member.roles.cache.has(roleId)) {
      return;
    }

    await member.roles.add(role, `Level ${level} reward`);
    logger.info(`Awarded role ${role.name} to ${member.user.tag} for reaching level ${level}`);
  } catch (error) {
    logger.error(`Failed to award role reward to ${member.user.id}:`, error);
  }
}

async function sendLevelUpAnnouncement(guild, member, levelData, config, meta = {}) {
  try {
    if (!config.levelUpChannel) {
      return;
    }

    const levelUpChannel =
      guild.channels.cache.get(config.levelUpChannel) ||
      (await guild.channels.fetch(config.levelUpChannel).catch(() => null));

    if (!levelUpChannel || !levelUpChannel.isTextBased()) {
      return;
    }

    const permissions = levelUpChannel.permissionsFor(guild.members.me);
    if (!permissions || !permissions.has(['SendMessages', 'EmbedLinks'])) {
      logger.warn(`Missing permissions to send levelup message in ${levelUpChannel.id}`);
      return;
    }

    const xpNeeded = meta.xpNeeded || getXpForLevel(levelData.level);
    const xpEarned = meta.xpEarned ?? 0;
    const rewardRoleText = resolveRewardRoleText(guild, member, config.roleRewards, levelData.level);
    const avatarUrl = member.user.displayAvatarURL({ size: 256, extension: 'png' });
    const guildIconUrl = guild.iconURL({ size: 128, extension: 'png' }) || undefined;

    const rawCustom = (config.levelUpMessage || '').trim();
    const hasCustomPlaceholders = rawCustom.includes('{user}') || rawCustom.includes('{level}');
    const headlineLine = hasCustomPlaceholders
      ? rawCustom
          .replace(/{user}/g, member.toString())
          .replace(/{level}/g, String(levelData.level))
          .replace(/{xp}/g, String(levelData.xp))
          .replace(/{xpNeeded}/g, String(xpNeeded))
      : `${member.toString()} reached Level ${levelData.level}!`;

    const embed = new EmbedBuilder()
      .setColor('#f1c40f')
      .setDescription(
        `${CUSTOM_EMOJIS.levelUp} **LEVEL UP!**\n` +
        `${headlineLine}\n\n` +
        `${CUSTOM_EMOJIS.congrats} **CONGRATULATIONS!**`,
      )
      .setThumbnail(avatarUrl)
      .addFields(
        {
          name: `${CUSTOM_EMOJIS.member} Member`,
          value: member.toString(),
          inline: true,
        },
        {
          name: `${CUSTOM_EMOJIS.level} Level`,
          value: `**${levelData.level}**`,
          inline: true,
        },
        {
          name: `${CUSTOM_EMOJIS.role} Role`,
          value: rewardRoleText,
          inline: true,
        },
        {
          name: `${CUSTOM_EMOJIS.xpEarned} XP Earned`,
          value: `+${xpEarned} XP`,
          inline: true,
        },
        {
          name: `${CUSTOM_EMOJIS.currentXp} Current XP`,
          value: `**${levelData.xp} / ${xpNeeded} XP**`,
          inline: true,
        },
        {
          name: `${CUSTOM_EMOJIS.xpSource} XP Source`,
          value: `${CUSTOM_EMOJIS.chat} Chat`,
          inline: true,
        },
        {
          name: `${CUSTOM_EMOJIS.progress} Progress`,
          value: buildProgressBar(levelData.xp, xpNeeded, 10),
          inline: false,
        },
      )
      .setFooter({
        text: `${guild.name} • Level System`,
        iconURL: guildIconUrl,
      })
      .setTimestamp();

    await levelUpChannel.send({ embeds: [embed] }).catch((error) => {
      logger.error(`Failed to send level up message in channel ${levelUpChannel.id}:`, error);
    });
  } catch (error) {
    logger.error('Error sending level up announcement:', error);
  }
}
