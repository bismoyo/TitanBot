// xpSystem.js

import { EmbedBuilder } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { getLevelingConfig, getXpForLevel, getUserLevelData, saveUserLevelData } from './leveling.js';
import { Mutex } from '../../utils/mutex.js';
import { wrapServiceBoundary } from '../../utils/errorHandler.js';

function buildProgressBar(current, needed, length = 10) {
  const safeNeeded = Math.max(1, Number(needed) || 1);
  const ratio = Math.max(0, Math.min(1, (Number(current) || 0) / safeNeeded));
  const filled = Math.round(ratio * length);
  const empty = Math.max(0, length - filled);
  const percent = Math.floor(ratio * 100);
  const bar = `${'\u2591'.repeat(filled)}${'\u2591'.repeat(empty)}`;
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

      logger.info(`\u{1F389} ${member.user.tag} leveled up to level ${levelData.level} in ${guild.name}`);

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
      logger.warn(`\u26A0\uFE0F Role ${roleId} not found for level ${level} reward in guild ${guild.id}`);
      return;
    }

    if (member.roles.cache.has(roleId)) {
      return;
    }

    await member.roles.add(role, `Level ${level} reward`);
    logger.info(`\u{1F3C5} Awarded role ${role.name} to ${member.user.tag} for reaching level ${level}`);
  } catch (error) {
    logger.error(`\u274C Failed to award role reward to ${member.user.id}:`, error);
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
      logger.warn(`\u26A0\uFE0F Missing permissions to send levelup message in ${levelUpChannel.id}`);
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
        `\u{1F389} **LEVEL UP!**\n` +
        `${headlineLine}\n\n` +
        `**CONGRATULATIONS!**`,
      )
      .setThumbnail(avatarUrl)
      .addFields(
        {
          name: '\u{1F464} Member',
          value: member.toString(),
          inline: true,
        },
        {
          name: '\u2B50 Level',
          value: `**${levelData.level}**`,
          inline: true,
        },
        {
          name: '\u{1F3C5} Role',
          value: rewardRoleText,
          inline: true,
        },
        {
          name: '\u2728 XP Earned',
          value: `+${xpEarned} XP`,
          inline: true,
        },
        {
          name: '\u{1F4CA} Current XP',
          value: `**${levelData.xp} / ${xpNeeded} XP**`,
          inline: true,
        },
        {
          name: '\u{1F3AF} XP Source',
          value: '\u{1F4AC} Chat',
          inline: true,
        },
        {
          name: '\u{1F4C8} Progress',
          value: buildProgressBar(levelData.xp, xpNeeded, 10),
          inline: false,
        },
      )
      .setFooter({
        text: `${guild.name} \u2022 Level System`,
        iconURL: guildIconUrl,
      })
      .setTimestamp();

    await levelUpChannel.send({ embeds: [embed] }).catch((error) => {
      logger.error(`\u274C Failed to send level up message in channel ${levelUpChannel.id}:`, error);
    });
  } catch (error) {
    logger.error('\u274C Error sending level up announcement:', error);
  }
}
