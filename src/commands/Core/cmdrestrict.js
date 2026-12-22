import {
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  ChannelSelectMenuBuilder,
  ChannelType,
  ComponentType,
  MessageFlags,
  PermissionFlagsBits,
} from 'discord.js';
import { getColor } from '../../config/bot.js';
import { getGuildConfig, setGuildConfig } from '../../services/config/guildConfig.js';
import { normalizeChannelRestrictionConfig } from '../../services/commandRestrictionService.js';
import { startDashboardSession } from '../../utils/dashboardSession.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

function isOwnerOrAdmin(interaction) {
  if (!interaction.inGuild()) return false;
  if (interaction.guild.ownerId === interaction.user.id) return true;
  return Boolean(interaction.memberPermissions?.has?.('Administrator'));
}

function formatRules(rules) {
  const entries = Object.entries(rules || {});
  if (entries.length === 0) {
    return '`Belum ada pembatasan command per channel.`';
  }

  return entries
    .map(([cmd, channelIds]) => `• \`/${cmd}\` → ${channelIds.map((id) => `<#${id}>`).join(', ')}`)
    .join('\n');
}

function buildEmbed(guild, cfg) {
  return new EmbedBuilder()
    .setTitle('🔒 Command Channel Restriction Dashboard')
    .setDescription(
      `Kelola pembatasan channel untuk command member di **${guild.name}**.\n` +
      `Fitur ini terpisah dari \`/commands\` (yang mengatur aktif/nonaktif command secara global).`,
    )
    .setColor(cfg.enabled ? getColor('success') : getColor('error'))
    .addFields(
      {
        name: 'Status Fitur',
        value: cfg.enabled ? '🟢 **ENABLED**' : '🔴 **DISABLED**',
        inline: true,
      },
      {
        name: 'Owner / Admin Bypass',
        value: cfg.bypassAdmins ? '✅ Aktif' : '❌ Nonaktif',
        inline: true,
      },
      {
        name: 'Daftar Aturan',
        value: formatRules(cfg.rules),
        inline: false,
      },
    )
    .setFooter({ text: `${guild.name} • Channel Restriction` })
    .setTimestamp();
}

function buildRows(guildId, cfg) {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`cmdch_toggle_${guildId}`)
        .setLabel(cfg.enabled ? 'Disable' : 'Enable')
        .setStyle(cfg.enabled ? ButtonStyle.Danger : ButtonStyle.Success)
        .setEmoji(cfg.enabled ? '🔴' : '🟢'),
      new ButtonBuilder()
        .setCustomId(`cmdch_add_${guildId}`)
        .setLabel('Add / Edit Rule')
        .setStyle(ButtonStyle.Primary)
        .setEmoji('➕'),
      new ButtonBuilder()
        .setCustomId(`cmdch_remove_${guildId}`)
        .setLabel('Remove Rule')
        .setStyle(ButtonStyle.Secondary)
        .setEmoji('➖')
        .setDisabled(Object.keys(cfg.rules || {}).length === 0),
      new ButtonBuilder()
        .setCustomId(`cmdch_bypass_${guildId}`)
        .setLabel('Admin Bypass')
        .setStyle(ButtonStyle.Secondary)
        .setEmoji('🛡️'),
    ),
  ];
}

async function saveCfg(client, guildId, guildConfig, nextCfg) {
  const normalized = normalizeChannelRestrictionConfig(nextCfg);
  guildConfig.commandChannelRestrictions = normalized;
  await setGuildConfig(client, guildId, guildConfig);
  return normalized;
}

export default {
  data: new SlashCommandBuilder()
    .setName('cmdrestrict')
    .setDescription('Dashboard pembatasan command per channel khusus Owner/Admin')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setDMPermission(false),
  category: 'Core',

  async execute(interaction, _config, client) {
    if (!isOwnerOrAdmin(interaction)) {
      await interaction.reply({
        content: '❌ Dashboard ini hanya bisa digunakan oleh **Server Owner** atau **Administrator**.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const guildId = interaction.guild.id;
    const guildConfig = await getGuildConfig(client, guildId);
    let cfg = normalizeChannelRestrictionConfig(guildConfig.commandChannelRestrictions);

    const refresh = async () => {
      await InteractionHelper.safeEditReply(interaction, {
        embeds: [buildEmbed(interaction.guild, cfg)],
        components: buildRows(guildId, cfg),
      }).catch(() => {});
    };

    await startDashboardSession({
      interaction,
      embeds: [buildEmbed(interaction.guild, cfg)],
      components: buildRows(guildId, cfg),
      buttonMatcher: (id) =>
        id === `cmdch_toggle_${guildId}` ||
        id === `cmdch_add_${guildId}` ||
        id === `cmdch_remove_${guildId}` ||
        id === `cmdch_bypass_${guildId}`,
      onButton: async (btn) => {
        if (!isOwnerOrAdmin(btn)) {
          await btn.reply({
            content: '❌ Hanya Owner atau Administrator yang bisa mengubah pengaturan ini.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        if (btn.customId === `cmdch_toggle_${guildId}`) {
          await btn.deferUpdate();
          cfg = await saveCfg(client, guildId, guildConfig, { ...cfg, enabled: !cfg.enabled });
          await refresh();
          return;
        }

        if (btn.customId === `cmdch_bypass_${guildId}`) {
          await btn.deferUpdate();
          cfg = await saveCfg(client, guildId, guildConfig, { ...cfg, bypassAdmins: !cfg.bypassAdmins });
          await refresh();
          return;
        }

        if (btn.customId === `cmdch_remove_${guildId}`) {
          const keys = Object.keys(cfg.rules || {});
          if (!keys.length) return;

          const menu = new StringSelectMenuBuilder()
            .setCustomId(`cmdch_rm_${guildId}`)
            .setPlaceholder('Pilih command yang akan dihapus aturannya...')
            .addOptions(keys.slice(0, 25).map((cmd) => ({ label: `/${cmd}`, value: cmd })));

          const replyResult = await btn.reply({
            content: 'Pilih command yang ingin dihapus pembatasan channel-nya:',
            components: [new ActionRowBuilder().addComponents(menu)],
            flags: MessageFlags.Ephemeral,
            withResponse: true,
          });

          const msg = replyResult?.resource?.message || (await btn.fetchReply().catch(() => null));
          if (!msg) return;

          const picked = await msg
            .awaitMessageComponent({
              componentType: ComponentType.StringSelect,
              filter: (i) => i.user.id === btn.user.id,
              time: 60_000,
            })
            .catch(() => null);

          if (!picked) return;

          const nextRules = { ...cfg.rules };
          delete nextRules[picked.values[0]];
          cfg = await saveCfg(client, guildId, guildConfig, { ...cfg, rules: nextRules });

          await picked.update({
            content: `✅ Aturan channel untuk \`/${picked.values[0]}\` dihapus.`,
            components: [],
          });
          await refresh();
          return;
        }

        if (btn.customId === `cmdch_add_${guildId}`) {
          const cmdNames = [...(client.commands?.keys?.() || [])]
            .map((k) => String(k).toLowerCase())
            .filter((k) => k && k !== 'cmdrestrict')
            .sort();

          if (!cmdNames.length) {
            await btn.reply({
              content: 'Daftar command belum tersedia.',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }

          const pageSize = 25;
          const totalPages = Math.max(1, Math.ceil(cmdNames.length / pageSize));
          let page = 0;

          const buildCmdMenu = (pageIndex) =>
            new StringSelectMenuBuilder()
              .setCustomId(`cmdch_cmd_${guildId}`)
              .setPlaceholder(`1. Pilih command... (${pageIndex + 1}/${totalPages})`)
              .addOptions(
                cmdNames
                  .slice(pageIndex * pageSize, (pageIndex + 1) * pageSize)
                  .map((cmd) => ({ label: `/${cmd}`, value: cmd })),
              );

          const buildChanMenu = () =>
            new ChannelSelectMenuBuilder()
              .setCustomId(`cmdch_chan_${guildId}`)
              .setPlaceholder('2. Pilih channel yang diizinkan...')
              .addChannelTypes(ChannelType.GuildText)
              .setMinValues(1)
              .setMaxValues(10);

          const buildPagerRow = (pageIndex) =>
            new ActionRowBuilder().addComponents(
              new ButtonBuilder()
                .setCustomId(`cmdch_prev_${guildId}`)
                .setLabel('Previous')
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(pageIndex <= 0),
              new ButtonBuilder()
                .setCustomId(`cmdch_next_${guildId}`)
                .setLabel('Next')
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(pageIndex >= totalPages - 1),
            );

          const buildComponents = (pageIndex) => [
            new ActionRowBuilder().addComponents(buildCmdMenu(pageIndex)),
            new ActionRowBuilder().addComponents(buildChanMenu()),
            buildPagerRow(pageIndex),
          ];

          const replyResult = await btn.reply({
            content: `Pilih **command** (halaman ${page + 1}/${totalPages}) lalu pilih **channel** yang diizinkan:`,
            components: buildComponents(page),
            flags: MessageFlags.Ephemeral,
            withResponse: true,
          });

          const replyMsg = replyResult?.resource?.message || (await btn.fetchReply().catch(() => null));
          if (!replyMsg) return;

          let chosenCmd = null;
          let chosenChannels = null;

          const collector = replyMsg.createMessageComponentCollector({
            filter: (i) => i.user.id === btn.user.id,
            time: 90_000,
          });

          collector.on('collect', async (comp) => {
            if (comp.isButton()) {
              if (comp.customId === `cmdch_prev_${guildId}`) {
                page = Math.max(0, page - 1);
              } else if (comp.customId === `cmdch_next_${guildId}`) {
                page = Math.min(totalPages - 1, page + 1);
              }
              await comp.update({
                content: `Pilih **command** (halaman ${page + 1}/${totalPages}) lalu pilih **channel** yang diizinkan:`,
                components: buildComponents(page),
              });
              return;
            }

            if (comp.isStringSelectMenu()) {
              chosenCmd = comp.values[0];
              await comp.deferUpdate();
            } else if (comp.isChannelSelectMenu()) {
              chosenChannels = comp.values;
              await comp.deferUpdate();
            }

            if (chosenCmd && chosenChannels?.length) {
              collector.stop('saved');
            }
          });

          collector.on('end', async (_col, reason) => {
            if (reason !== 'saved' || !chosenCmd || !chosenChannels?.length) {
              await btn.editReply({
                content: '⏱️ Sesi berakhir atau pilihan belum lengkap.',
                components: [],
              }).catch(() => {});
              return;
            }

            cfg = await saveCfg(client, guildId, guildConfig, {
              ...cfg,
              rules: { ...cfg.rules, [chosenCmd]: chosenChannels },
            });

            await btn.editReply({
              content: `✅ \`/${chosenCmd}\` sekarang hanya bisa dipakai di ${chosenChannels.map((id) => `<#${id}>`).join(', ')}.`,
              components: [],
            }).catch(() => {});
            await refresh();
          });
        }
      },
    });
  },
};
