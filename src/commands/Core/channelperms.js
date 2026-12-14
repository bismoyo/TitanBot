import {
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  ChannelSelectMenuBuilder,
  RoleSelectMenuBuilder,
  ChannelType,
  PermissionsBitField,
  MessageFlags,
} from 'discord.js';
import { getColor } from '../../config/bot.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { logger } from '../../utils/logger.js';

const RAW_CREATE_POLLS_BIT = 1n << 49n;
const NATIVE_CREATE_POLLS = PermissionsBitField.Flags.CreatePolls;
const CREATE_POLLS_FLAG = NATIVE_CREATE_POLLS ?? RAW_CREATE_POLLS_BIT;
const IS_CREATE_POLLS_RAW_BIT = !NATIVE_CREATE_POLLS;

const RAW_GROUP_1 = [
  { key: 'ViewChannel', label: 'View Channel', flag: PermissionsBitField.Flags.ViewChannel },
  { key: 'ManageChannels', label: 'Manage Channel', flag: PermissionsBitField.Flags.ManageChannels },
  { key: 'ManageRoles', label: 'Manage Permissions', flag: PermissionsBitField.Flags.ManageRoles },
  { key: 'ManageWebhooks', label: 'Manage Webhooks', flag: PermissionsBitField.Flags.ManageWebhooks },
  { key: 'CreateInstantInvite', label: 'Create Invite', flag: PermissionsBitField.Flags.CreateInstantInvite },
  { key: 'SendMessages', label: 'Send Messages', flag: PermissionsBitField.Flags.SendMessages },
  { key: 'SendMessagesInThreads', label: 'Send Messages in Threads', flag: PermissionsBitField.Flags.SendMessagesInThreads },
  { key: 'CreatePublicThreads', label: 'Create Public Threads', flag: PermissionsBitField.Flags.CreatePublicThreads },
  { key: 'CreatePrivateThreads', label: 'Create Private Threads', flag: PermissionsBitField.Flags.CreatePrivateThreads },
  { key: 'EmbedLinks', label: 'Embed Links', flag: PermissionsBitField.Flags.EmbedLinks },
  { key: 'AttachFiles', label: 'Attach Files', flag: PermissionsBitField.Flags.AttachFiles },
  { key: 'AddReactions', label: 'Add Reactions', flag: PermissionsBitField.Flags.AddReactions },
  { key: 'UseExternalEmojis', label: 'Use External Emoji', flag: PermissionsBitField.Flags.UseExternalEmojis },
  { key: 'UseExternalStickers', label: 'Use External Stickers', flag: PermissionsBitField.Flags.UseExternalStickers },
  { key: 'MentionEveryone', label: 'Mention @everyone, @here, All Roles', flag: PermissionsBitField.Flags.MentionEveryone },
];

const RAW_GROUP_2 = [
  { key: 'ManageMessages', label: 'Manage Messages', flag: PermissionsBitField.Flags.ManageMessages },
  { key: 'PinMessages', label: 'Pin Messages', flag: PermissionsBitField.Flags.PinMessages },
  { key: 'BypassSlowmode', label: 'Bypass Slowmode', flag: PermissionsBitField.Flags.BypassSlowmode },
  { key: 'ManageThreads', label: 'Manage Threads', flag: PermissionsBitField.Flags.ManageThreads },
  { key: 'ReadMessageHistory', label: 'Read Message History', flag: PermissionsBitField.Flags.ReadMessageHistory },
  { key: 'SendTTSMessages', label: 'Send Text-to-Speech Messages', flag: PermissionsBitField.Flags.SendTTSMessages },
  { key: 'SendVoiceMessages', label: 'Send Voice Messages', flag: PermissionsBitField.Flags.SendVoiceMessages },
  { key: 'CreatePolls', label: 'Create Polls', flag: CREATE_POLLS_FLAG, rawBit: IS_CREATE_POLLS_RAW_BIT },
  { key: 'UseApplicationCommands', label: 'Use Application Commands', flag: PermissionsBitField.Flags.UseApplicationCommands },
  { key: 'UseEmbeddedActivities', label: 'Use Activities', flag: PermissionsBitField.Flags.UseEmbeddedActivities },
  { key: 'UseExternalApps', label: 'Use External Apps', flag: PermissionsBitField.Flags.UseExternalApps },
];

function sanitizePermGroup(list) {
  return list.filter((item) => {
    if (item.flag === undefined || item.flag === null) return false;
    try {
      PermissionsBitField.resolve(item.flag);
      return true;
    } catch {
      return false;
    }
  });
}

const PERM_OPTIONS_GROUP_1 = sanitizePermGroup(RAW_GROUP_1);
const PERM_OPTIONS_GROUP_2 = sanitizePermGroup(RAW_GROUP_2);
const ALL_PERM_OPTIONS = [...PERM_OPTIONS_GROUP_1, ...PERM_OPTIONS_GROUP_2];

const STATE_META = {
  allow: { label: 'Allow (✓)', emoji: '✅', value: true },
  neutral: { label: 'Neutral (/)', emoji: '➖', value: null },
  deny: { label: 'Deny (✗)', emoji: '❌', value: false },
};

function canManageChannelPerms(interaction) {
  if (!interaction.inGuild()) return false;
  if (interaction.guild.ownerId === interaction.user.id) return true;
  return Boolean(interaction.memberPermissions?.has?.(PermissionsBitField.Flags.ManageRoles));
}

function getOverwriteState(channel, roleId, flag) {
  if (flag === undefined || flag === null) return 'neutral';
  const overwrite = channel?.permissionOverwrites?.cache?.get(roleId);
  if (!overwrite) return 'neutral';

  try {
    const resolvedBit = BigInt(PermissionsBitField.resolve(flag));
    const allowBit = BigInt(overwrite.allow?.bitfield ?? 0n);
    const denyBit = BigInt(overwrite.deny?.bitfield ?? 0n);

    if ((allowBit & resolvedBit) === resolvedBit) return 'allow';
    if ((denyBit & resolvedBit) === resolvedBit) return 'deny';
    return 'neutral';
  } catch {
    if (overwrite.allow?.has?.(flag)) return 'allow';
    if (overwrite.deny?.has?.(flag)) return 'deny';
    return 'neutral';
  }
}

function getSelectedPerms(permKeys) {
  if (!Array.isArray(permKeys) || permKeys.length === 0) return [];
  return permKeys
    .map((key) => ALL_PERM_OPTIONS.find((p) => p.key === key))
    .filter(Boolean);
}

async function applyRoleOverwrite(targetChannel, roleId, selectedPerms, modeValue, reason) {
  const nativePerms = selectedPerms.filter((p) => !p.rawBit && PermissionsBitField.Flags[p.key] !== undefined);
  const rawBitPerms = selectedPerms.filter((p) => p.rawBit || PermissionsBitField.Flags[p.key] === undefined);

  if (nativePerms.length > 0) {
    const permPatch = Object.fromEntries(nativePerms.map((p) => [p.key, modeValue]));
    await targetChannel.permissionOverwrites.edit(roleId, permPatch, { reason });
  }

  if (rawBitPerms.length > 0) {
    const combinedBit = rawBitPerms.reduce(
      (acc, p) => acc | BigInt(PermissionsBitField.resolve(p.flag)),
      0n,
    );
    const fetchedOverwrite = await targetChannel.permissionOverwrites.fetch(roleId).catch(() => null)
      || targetChannel.permissionOverwrites.cache.get(roleId);

    let allowBit = BigInt(fetchedOverwrite?.allow?.bitfield ?? 0n);
    let denyBit = BigInt(fetchedOverwrite?.deny?.bitfield ?? 0n);

    allowBit &= ~combinedBit;
    denyBit &= ~combinedBit;

    if (modeValue === true) {
      allowBit |= combinedBit;
    } else if (modeValue === false) {
      denyBit |= combinedBit;
    }

    await targetChannel.permissionOverwrites.edit(
      roleId,
      {
        allow: allowBit,
        deny: denyBit,
      },
      { reason },
    );
  }
}

function buildEmbed(guild, state) {
  const targetChannel = state.channelId ? guild.channels.cache.get(state.channelId) : null;
  const selectedPerms = getSelectedPerms(state.permKeys);
  const modeMeta = STATE_META[state.mode] || STATE_META.deny;

  const permSummary = selectedPerms.length > 0
    ? selectedPerms.map((p) => `\`${p.label}\``).join(', ')
    : '`Belum ada permission dipilih (pilih di menu 3A atau 3B)`';

  const roleSummary = state.roleIds.length
    ? state.roleIds.map((id) => `<@&${id}>`).join(', ')
    : '`Belum ada role dipilih (bisa pilih banyak role sekaligus)`';

  const supportsOverwrites = Boolean(targetChannel?.permissionOverwrites?.edit);
  const currentStatesText = targetChannel && state.roleIds.length && selectedPerms.length
    ? supportsOverwrites
      ? state.roleIds
          .map((roleId) => {
            const perPermSummary = selectedPerms
              .map((perm) => {
                const cur = getOverwriteState(targetChannel, roleId, perm.flag);
                const badge = cur === 'allow' ? '✅ Allow' : cur === 'deny' ? '❌ Deny' : '➖ Neutral';
                return `${perm.label}: **${badge}**`;
              })
              .join(' | ');
            return `• <@&${roleId}> → ${perPermSummary}`;
          })
          .join('\n')
      : '`Thread tidak memiliki permission overwrite sendiri; izin thread diterapkan ke parent channel.`'
    : '`Pilih channel/thread, role, dan permission untuk melihat status permission saat ini.`';

  return new EmbedBuilder()
    .setTitle('🛡️ Channel & Thread Permission Bulk Dashboard')
    .setDescription(
      `Atur **satu atau beberapa permission sekaligus** untuk **satu atau beberapa role sekaligus** di **${guild.name}**.\n` +
      `Mendukung status **Allow (✓)**, **Neutral (/)** , dan **Deny (✗)** untuk seluruh permission pada menu Channel Permissions.`,
    )
    .setColor(getColor('info'))
    .addFields(
      {
        name: '1. Target Channel / Thread',
        value: targetChannel ? `<#${targetChannel.id}>` : '`Belum dipilih`',
        inline: true,
      },
      {
        name: '2. Aksi yang Akan Diterapkan',
        value: `${modeMeta.emoji} **${modeMeta.label}**`,
        inline: true,
      },
      {
        name: '3. Permission Terpilih (Multi-Select)',
        value: permSummary.slice(0, 1024),
        inline: false,
      },
      {
        name: '4. Role Terpilih (Multi-Role)',
        value: roleSummary.slice(0, 1024),
        inline: false,
      },
      {
        name: 'Status Permission Saat Ini',
        value: currentStatesText.slice(0, 1024),
        inline: false,
      },
    )
    .setFooter({ text: `${guild.name} • Bulk Channel & Thread Permissions` })
    .setTimestamp();
}

function buildRows(guildId, state) {
  const selectedPerms = getSelectedPerms(state.permKeys);
  const selectedSet = new Set(selectedPerms.map((p) => p.key));
  const readyToApply = Boolean(state.channelId && state.roleIds.length > 0 && selectedPerms.length > 0);

  return [
    new ActionRowBuilder().addComponents(
      new ChannelSelectMenuBuilder()
        .setCustomId(`cperm_chan_${guildId}`)
        .setPlaceholder('1. Pilih channel atau thread target...')
        .addChannelTypes(
          ChannelType.GuildText,
          ChannelType.GuildAnnouncement,
          ChannelType.GuildForum,
          ChannelType.PublicThread,
          ChannelType.PrivateThread,
          ChannelType.AnnouncementThread,
        )
        .setMinValues(1)
        .setMaxValues(1),
    ),
    new ActionRowBuilder().addComponents(
      new RoleSelectMenuBuilder()
        .setCustomId(`cperm_roles_${guildId}`)
        .setPlaceholder('2. Pilih satu atau beberapa role sekaligus...')
        .setMinValues(1)
        .setMaxValues(15),
    ),
    new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`cperm_perm1_${guildId}`)
        .setPlaceholder('3A. Pilih permission (Channel, Thread, Embed, Emoji)...')
        .setMinValues(1)
        .setMaxValues(Math.max(1, PERM_OPTIONS_GROUP_1.length))
        .addOptions(
          PERM_OPTIONS_GROUP_1.map((p) => ({
            label: p.label,
            value: p.key,
            default: selectedSet.has(p.key),
          })),
        ),
    ),
    new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`cperm_perm2_${guildId}`)
        .setPlaceholder('3B. Pilih permission (Messages, Polls, Threads, Apps)...')
        .setMinValues(1)
        .setMaxValues(Math.max(1, PERM_OPTIONS_GROUP_2.length))
        .addOptions(
          PERM_OPTIONS_GROUP_2.map((p) => ({
            label: p.label,
            value: p.key,
            default: selectedSet.has(p.key),
          })),
        ),
    ),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`cperm_mode_allow_${guildId}`)
        .setLabel('Allow ✓')
        .setStyle(state.mode === 'allow' ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`cperm_mode_neutral_${guildId}`)
        .setLabel('Neutral /')
        .setStyle(state.mode === 'neutral' ? ButtonStyle.Primary : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`cperm_mode_deny_${guildId}`)
        .setLabel('Deny ✗')
        .setStyle(state.mode === 'deny' ? ButtonStyle.Danger : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`cperm_apply_${guildId}`)
        .setLabel('Apply to Selected Roles')
        .setStyle(ButtonStyle.Primary)
        .setEmoji('⚡')
        .setDisabled(!readyToApply),
    ),
  ];
}

export default {
  data: new SlashCommandBuilder()
    .setName('channelperms')
    .setDescription('Atur seluruh permission channel, thread & apps untuk banyak role sekaligus'),
  category: 'Core',

  async execute(interaction) {
    if (!canManageChannelPerms(interaction)) {
      await interaction.reply({
        content: '❌ Kamu butuh izin **Manage Permissions (Manage Roles)** atau menjadi **Server Owner** untuk memakai dashboard ini.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const guild = interaction.guild;
    const guildId = guild.id;
    const state = {
      channelId: interaction.channelId || null,
      roleIds: [],
      permKeys: [],
      mode: 'deny',
    };

    const refresh = async () => {
      await InteractionHelper.safeEditReply(interaction, {
        embeds: [buildEmbed(guild, state)],
        components: buildRows(guildId, state),
      }).catch(() => {});
    };

    await refresh();

    const msg = await interaction.fetchReply().catch(() => null);
    if (!msg) return;

    const collector = msg.createMessageComponentCollector({
      filter: (i) => i.user.id === interaction.user.id,
      time: 10 * 60 * 1000,
    });

    collector.on('collect', async (comp) => {
      if (!canManageChannelPerms(comp)) {
        await comp.reply({
          content: '❌ Izin tidak mencukupi untuk mengubah permission channel.',
          flags: MessageFlags.Ephemeral,
        }).catch(() => {});
        return;
      }

      if (comp.customId === `cperm_chan_${guildId}` && comp.isChannelSelectMenu()) {
        state.channelId = comp.values[0];
        await guild.channels.fetch(state.channelId, { force: true }).catch(() => null);
        await comp.deferUpdate().catch(() => {});
        await refresh();
        return;
      }

      if (comp.customId === `cperm_roles_${guildId}` && comp.isRoleSelectMenu()) {
        state.roleIds = [...new Set(comp.values)];
        if (state.channelId) {
          await guild.channels.fetch(state.channelId, { force: true }).catch(() => null);
        }
        await comp.deferUpdate().catch(() => {});
        await refresh();
        return;
      }

      if (comp.customId === `cperm_perm1_${guildId}` && comp.isStringSelectMenu()) {
        const group1Keys = new Set(PERM_OPTIONS_GROUP_1.map((p) => p.key));
        const keptFromGroup2 = state.permKeys.filter((k) => !group1Keys.has(k));
        state.permKeys = [...new Set([...keptFromGroup2, ...comp.values])];
        await comp.deferUpdate().catch(() => {});
        await refresh();
        return;
      }

      if (comp.customId === `cperm_perm2_${guildId}` && comp.isStringSelectMenu()) {
        const group2Keys = new Set(PERM_OPTIONS_GROUP_2.map((p) => p.key));
        const keptFromGroup1 = state.permKeys.filter((k) => !group2Keys.has(k));
        state.permKeys = [...new Set([...keptFromGroup1, ...comp.values])];
        await comp.deferUpdate().catch(() => {});
        await refresh();
        return;
      }

      if (comp.customId === `cperm_mode_allow_${guildId}`) {
        state.mode = 'allow';
        await comp.deferUpdate().catch(() => {});
        await refresh();
        return;
      }

      if (comp.customId === `cperm_mode_neutral_${guildId}`) {
        state.mode = 'neutral';
        await comp.deferUpdate().catch(() => {});
        await refresh();
        return;
      }

      if (comp.customId === `cperm_mode_deny_${guildId}`) {
        state.mode = 'deny';
        await comp.deferUpdate().catch(() => {});
        await refresh();
        return;
      }

      if (comp.customId === `cperm_apply_${guildId}`) {
        await comp.deferUpdate().catch(() => {});

        const rawChannel = await guild.channels.fetch(state.channelId, { force: true }).catch(() => null);
        if (!rawChannel) {
          await comp.followUp({
            content: '❌ Channel atau thread tidak ditemukan.',
            flags: MessageFlags.Ephemeral,
          }).catch(() => {});
          return;
        }

        const isThread = rawChannel.isThread?.();
        const targetForOverwrites = isThread && rawChannel.parent ? rawChannel.parent : rawChannel;
        if (!targetForOverwrites?.permissionOverwrites?.edit) {
          await comp.followUp({
            content: '❌ Target tidak mendukung permission overwrite.',
            flags: MessageFlags.Ephemeral,
          }).catch(() => {});
          return;
        }

        const selectedPerms = getSelectedPerms(state.permKeys);
        if (selectedPerms.length === 0) {
          await comp.followUp({
            content: '❌ Pilih minimal satu permission terlebih dahulu.',
            flags: MessageFlags.Ephemeral,
          }).catch(() => {});
          return;
        }

        const modeMeta = STATE_META[state.mode] || STATE_META.deny;
        const failed = [];
        const reasonText = `Bulk permission update (${selectedPerms.map((p) => p.label).join(', ')}) by ${interaction.user.tag} via /channelperms`;

        for (const roleId of state.roleIds) {
          try {
            await applyRoleOverwrite(targetForOverwrites, roleId, selectedPerms, modeMeta.value, reasonText);
          } catch (err) {
            const reason = err?.code ? `code ${err.code}: ${err.message}` : (err?.message || 'Unknown error');
            logger.warn(`[channelperms] Failed editing overwrite for role ${roleId} on channel ${targetForOverwrites.id}: ${reason}`);
            failed.push(`<@&${roleId}> (${reason})`);
          }
        }

        await guild.channels.fetch(targetForOverwrites.id, { force: true }).catch(() => null);
        await refresh();

        const permNamesText = selectedPerms.map((p) => `\`${p.label}\``).join(', ');
        const roleMentionsText = state.roleIds.map((id) => `<@&${id}>`).join(', ');
        const targetNote = isThread && rawChannel.parent
          ? ` (diterapkan ke parent channel <#${rawChannel.parent.id}> dari thread <#${rawChannel.id}>)`
          : ` di <#${rawChannel.id}>`;

        const summary = failed.length === 0
          ? `✅ Berhasil menerapkan **${modeMeta.label}** untuk ${permNamesText} pada ${roleMentionsText}${targetNote}.`
          : `⚠️ Sebagian gagal diterapkan (${failed.join(', ')}). Pastikan role bot berada di atas role target dan bot punya izin **Manage Roles**.`;

        await comp.followUp({
          content: summary,
          flags: MessageFlags.Ephemeral,
        }).catch(() => {});
      }
    });

    collector.on('end', async () => {
      await InteractionHelper.safeEditReply(interaction, {
        components: [],
      }).catch(() => {});
    });
  },
};
