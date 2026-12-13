// src/services/inviteTrackerService.js
import { Collection, PermissionFlagsBits } from 'discord.js';
import { logger } from '../utils/logger.js';

// Map<guildId, Map<inviteCode, { code, inviterId, uses, maxUses, channelId }>>
const inviteCache = new Map();

function serializeInvites(invitesCollection) {
  const map = new Map();
  for (const invite of invitesCollection.values()) {
    map.set(invite.code, {
      code: invite.code,
      inviterId: invite.inviter?.id || null,
      uses: invite.uses ?? 0,
      maxUses: invite.maxUses ?? 0,
      channelId: invite.channel?.id || invite.channelId || null,
    });
  }
  return map;
}

export async function cacheGuildInvites(guild) {
  try {
    const me = guild.members.me;
    if (!me?.permissions?.has(PermissionFlagsBits.ManageGuild)) {
      return new Map();
    }

    const invites = await guild.invites.fetch();
    const mapped = serializeInvites(invites);
    inviteCache.set(guild.id, mapped);
    return mapped;
  } catch (error) {
    logger.debug(`[InviteTracker] Failed to cache invites for guild ${guild.id}:`, error.message);
    return inviteCache.get(guild.id) || new Map();
  }
}

export async function cacheAllGuildsInvites(client) {
  for (const guild of client.guilds.cache.values()) {
    await cacheGuildInvites(guild);
  }
}

export function upsertCachedInvite(invite) {
  if (!invite?.guild?.id || !invite?.code) return;
  const guildMap = inviteCache.get(invite.guild.id) || new Map();
  guildMap.set(invite.code, {
    code: invite.code,
    inviterId: invite.inviter?.id || null,
    uses: invite.uses ?? 0,
    maxUses: invite.maxUses ?? 0,
    channelId: invite.channel?.id || invite.channelId || null,
  });
  inviteCache.set(invite.guild.id, guildMap);
}

export function removeCachedInvite(invite) {
  if (!invite?.guild?.id || !invite?.code) return;
  const guildMap = inviteCache.get(invite.guild.id);
  if (guildMap) {
    guildMap.delete(invite.code);
  }
}

export function getInviterActiveInvitesCount(guildId, inviterId) {
  if (!guildId || !inviterId) return 0;
  const guildMap = inviteCache.get(guildId);
  if (!guildMap) return 0;

  let total = 0;
  for (const item of guildMap.values()) {
    if (item.inviterId === inviterId) {
      total += item.uses ?? 0;
    }
  }
  return total;
}

/**
 * Mendeteksi invite mana yang dipakai saat `member` bergabung.
 * Mengembalikan { type: 'invite' | 'vanity' | 'unknown', code, inviterId, uses, channelId }
 */
export async function resolveUsedInvite(member) {
  const { guild } = member;
  const previousMap = inviteCache.get(guild.id) || new Map();

  const me = guild.members.me;
  if (!me?.permissions?.has(PermissionFlagsBits.ManageGuild)) {
    return { type: 'unknown', code: null, inviterId: null, uses: null, channelId: null };
  }

  let freshCollection = new Collection();
  try {
    freshCollection = await guild.invites.fetch();
  } catch (error) {
    logger.debug(`[InviteTracker] Failed to fetch invites on member join (${guild.id}):`, error.message);
    return { type: 'unknown', code: null, inviterId: null, uses: null, channelId: null };
  }

  const freshMap = serializeInvites(freshCollection);
  inviteCache.set(guild.id, freshMap);

  // 1. Cari invite yang jumlah `uses`-nya bertambah
  let matched = null;
  for (const [code, current] of freshMap.entries()) {
    const prev = previousMap.get(code);
    if (prev && current.uses > prev.uses) {
      matched = {
        type: 'invite',
        code,
        inviterId: current.inviterId,
        uses: current.uses,
        channelId: current.channelId,
      };
      break;
    }
    if (!prev && current.uses > 0) {
      matched = {
        type: 'invite',
        code,
        inviterId: current.inviterId,
        uses: current.uses,
        channelId: current.channelId,
      };
      break;
    }
  }

  // 2. Jika tidak ada yang bertambah, cek apakah ada invite lama yang hilang (kemungkinan `maxUses` tercapai lalu terhapus otomatis)
  if (!matched) {
    for (const [code, prev] of previousMap.entries()) {
      if (!freshMap.has(code) && prev.maxUses > 0 && prev.uses + 1 >= prev.maxUses) {
        matched = {
          type: 'invite',
          code,
          inviterId: prev.inviterId,
          uses: prev.uses + 1,
          channelId: prev.channelId,
        };
        break;
      }
    }
  }

  // 3. Cek Vanity URL jika server punya vanity code
  if (!matched && guild.vanityURLCode) {
    try {
      const vanityData = await guild.fetchVanityData();
      if (vanityData?.code) {
        return {
          type: 'vanity',
          code: vanityData.code,
          inviterId: null,
          uses: vanityData.uses ?? null,
          channelId: null,
        };
      }
    } catch {
      // Abaikan jika gagal mengambil data vanity
    }
  }

  return matched || { type: 'unknown', code: null, inviterId: null, uses: null, channelId: null };
}
