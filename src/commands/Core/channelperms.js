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
  ComponentType,
  PermissionsBitField,
  MessageFlags,
} from 'discord.js';
import { getColor } from '../../config/bot.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

const PERM_OPTIONS = [
  { key: 'ViewChannel', label: 'View Channel', flag: PermissionsBitField.Flags.ViewChannel },
  { key: 'ManageChannels', label: 'Manage Channel', flag: PermissionsBitField.Flags.ManageChannels },
  { key: 'ManageRoles', label: 'Manage Permissions', flag: PermissionsBitField.Flags.ManageRoles },
  { key: 'ManageWebhooks', label: 'Manage Webhooks', flag: PermissionsBitField.Flags.ManageWebhooks },
  { key: 'CreateInstantInvite', label: 'Create Invite', flag: PermissionsBitField.Flags.CreateInstantInvite },
  { key: 'SendMessages', label: 'Send Messages', flag: PermissionsBitField.Flags.SendMessages },
  { key: 'AttachFiles', label: 'Attach Files', flag: PermissionsBitField.Flags.AttachFiles },
  { key: 'EmbedLinks', label: 'Embed Links', flag: PermissionsBitField.Flags.EmbedLinks },
  { key: 'ReadMessageHistory', label: 'Read Message History', flag: PermissionsBitField.Flags.ReadMessageHistory },
  { key: 'MentionEveryone', label: 'Mention @everyone, @here, All Roles', flag: PermissionsBitField.Flags.MentionEveryone },
];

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
  const overwrite = channel?.permissionOverwrites?.cache?.get(roleId);
  if (!overwrite) return 'neutral';
  if (overwrite.allow?.has?.(flag)) return 'allow';
  if (overwrite.deny?.has?.(flag)) return 'deny';
  return 'neutral';
}

function buildEmbed(guild, state) {
  const targetChannel = state.channelId ? guild.channels.cache.get(state.channelId) : null;
  const permMeta = PERM_OPTIONS.find((p) => p.key === state.permKey) || PERM_OPTIONS[0];
  const modeMeta = STATE_META[state.mode] || STATE_META.deny;

  const roleSummary = state.roleIds.length
    ? state.roleIds.map((id) => `<@&${id}>`).join(', ')
    : '`Belum ada role dipilih (bisa pilih banyak role sekaligus)`';

  const currentStatesText = targetChannel && state.roleIds.length
    ? state.roleIds
        .map((roleId) => {
          const cur = getOverwriteState(targetChannel, roleId, permMeta.flag);
          const badge = cur === 'allow' ? '✅ Allow' : cur === 'deny' ? '❌ Deny' : '➖ Neutral';
          return `• <@&${roleId}> → **${badge}**`;
        })
        .join('\n')
    : '`Pilih channel dan role untuk melihat status permission saat ini.`';

  return new EmbedBuilder()
    .setTitle('🛡️ Channel Permission Bulk Dashboard')
    .setDescription(
      `Atur permission channel untuk **satu atau beberapa role sekaligus** di **${guild.name}** tanpa mengedit satu per satu.\n` +
      `Mendukung status **Allow (✓)**, **Neutral (/)** , dan **Deny (✗)** persis seperti menu Channel Permissions Discord.`,
    )
    .setColor(getColor('info'))
    .addFields(
      {
        name: '1. Target Channel',
        value: targetChannel ? `<#${targetChannel.id}>` : '`Belum dipilih`',
        inline: true,
      },
      {
        name: '2. Permission',
        value: `\`${permMeta.label}\``,
        inline: true,
      },
      {
        name: '3. Aksi yang Akan Diterapkan',
        value: `${modeMeta.emoji} **${modeMeta.label}**`,
        inline: true,
      },
      {
        name: '4. Role Terpilih (Multi-Role)',
        value: roleSummary,
        inline: false,
      },
      {
        name: `Status \`${permMeta.label}\` Saat Ini`,
        value: currentStatesText,
        inline: false,
      },
    )
    .setFooter({ text: `${guild.name} • Bulk Channel Permissions` })
    .setTimestamp();
}

function buildRows(guildId, state) {
  const readyToApply = Boolean(state.channelId && state.roleIds.length > 0);

  return [
    new ActionRowBuilder().addComponents(
      new ChannelSelectMenuBuilder()
        .setCustomId(`cperm_chan_${guildId}`)
        .setPlaceholder('1. Pilih channel target...')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum)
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
        .setCustomId(`cperm_perm_${guildId}`)
        .setPlaceholder('3. Pilih permission (View Channel, Manage Channel, dll.)...')
        .addOptions(
          PERM_OPTIONS.map((p) => ({
            label: p.label,
            value: p.key,
            default: p.key === state.permKey,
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
    .setDescription('Atur permission channel untuk banyak role sekaligus (Allow / Neutral / Deny)'),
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
      permKey: 'ManageChannels',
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
        await comp.deferUpdate().catch(() => {});
        await refresh();
        return;
      }

      if (comp.customId === `cperm_roles_${guildId}` && comp.isRoleSelectMenu()) {
        state.roleIds = [...new Set(comp.values)];
        await comp.deferUpdate().catch(() => {});
        await refresh();
        return;
      }

      if (comp.customId === `cperm_perm_${guildId}` && comp.isStringSelectMenu()) {
        state.permKey = comp.values[0];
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

        const channel = await guild.channels.fetch(state.channelId).catch(() => null);
        if (!channel?.permissionOverwrites?.edit) {
          await comp.followUp({
            content: '❌ Channel tidak ditemukan atau tidak mendukung permission overwrite.',
            flags: MessageFlags.Ephemeral,
          }).catch(() => {});
          return;
        }

        const permMeta = PERM_OPTIONS.find((p) => p.key === state.permKey) || PERM_OPTIONS[0];
        const modeMeta = STATE_META[state.mode] || STATE_META.deny;
        const failed = [];

        for (const roleId of state.roleIds) {
          const ok = await channel.permissionOverwrites
            .edit(roleId, { [state.permKey]: modeMeta.value }, {
              reason: `Bulk permission update by ${interaction.user.tag} via /channelperms`,
            })
            .then(() => true)
            .catch(() => false);
          if (!ok) failed.push(`<@&${roleId}>`);
        }

        await refresh();

        const summary = failed.length === 0
          ? `✅ Berhasil menerapkan **${modeMeta.label}** untuk \`${permMeta.label}\` pada ${state.roleIds.map((id) => `<@&${id}>`).join(', ')} di <#${channel.id}>.`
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
