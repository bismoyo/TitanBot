import { getGuildConfig } from './config/guildConfig.js';

export function normalizeChannelRestrictionConfig(raw) {
  const base = raw && typeof raw === 'object' ? raw : {};
  const rules = {};

  if (base.rules && typeof base.rules === 'object') {
    for (const [cmd, channels] of Object.entries(base.rules)) {
      const cleanCmd = String(cmd || '').trim().toLowerCase();
      if (!cleanCmd) continue;
      const list = Array.isArray(channels)
        ? [...new Set(channels.map(String).filter(Boolean))]
        : [];
      if (list.length > 0) {
        rules[cleanCmd] = list;
      }
    }
  }

  return {
    enabled: Boolean(base.enabled),
    bypassAdmins: base.bypassAdmins !== false,
    rules,
  };
}

export async function checkCommandChannelRestriction(client, guild, member, commandName, channelId) {
  if (!guild || !commandName) {
    return { allowed: true, allowedChannelIds: [] };
  }

  const guildConfig = await getGuildConfig(client, guild.id);
  const restriction = normalizeChannelRestrictionConfig(guildConfig?.commandChannelRestrictions);

  if (!restriction.enabled) {
    return { allowed: true, allowedChannelIds: [] };
  }

  if (restriction.bypassAdmins && member) {
    const isOwner = guild.ownerId === member.id;
    const isAdmin = member.permissions?.has?.('Administrator');
    if (isOwner || isAdmin) {
      return { allowed: true, allowedChannelIds: [] };
    }
  }

  const cleanCmd = String(commandName).trim().toLowerCase();
  const allowedChannelIds = restriction.rules[cleanCmd] || [];

  if (allowedChannelIds.length === 0) {
    return { allowed: true, allowedChannelIds: [] };
  }

  return {
    allowed: allowedChannelIds.includes(String(channelId)),
    allowedChannelIds,
  };
}
