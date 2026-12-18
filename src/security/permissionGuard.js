import { PermissionsBitField } from 'discord.js';
import { parseIdSet } from './abuseGuard.js';
import { isValidDiscordSnowflake } from './inputSanitizer.js';

export function isBotOwner(userId) {
  if (!userId) return false;
  const owners = parseIdSet(process.env.BOT_OWNER_IDS || process.env.OWNER_IDS);
  return owners.has(String(userId));
}

export function hasStaffRoleOrAdmin(member, staffRoleEnvKey = 'STAFF_ROLE_IDS') {
  if (!member) return false;
  if (member.permissions?.has(PermissionsBitField.Flags.Administrator)) {
    return true;
  }

  const staffRoleIds = parseIdSet(process.env[staffRoleEnvKey]);
  if (staffRoleIds.size === 0) return false;

  return member.roles?.cache?.some((role) => staffRoleIds.has(role.id)) ?? false;
}

export function isChannelAllowed(channelId, allowedIds = new Set()) {
  if (!isValidDiscordSnowflake(channelId)) return false;
  if (!allowedIds || allowedIds.size === 0) return true;
  return allowedIds.has(String(channelId));
}
