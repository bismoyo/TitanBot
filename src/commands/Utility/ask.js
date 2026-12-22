import { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } from 'discord.js';
import { createEmbed } from '../../utils/embeds.js';
import { checkRateLimit } from '../../utils/rateLimiter.js';
import { logger } from '../../utils/logger.js';
import {
  generateChannelChatReply,
  getConfiguredAiChannelIds,
  validateAiQuestion,
} from '../../services/aiService.js';

const ASK_COOLDOWN_ATTEMPTS = 1;
const ASK_COOLDOWN_WINDOW_MS = 60000; // Cooldown 60 detik per user

export default {
  category: 'Utility',
  data: new SlashCommandBuilder()
    .setName('ask')
    .setDescription('Tanya asisten AI server RF Online : Absolute Zero')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption((option) =>
      option
        .setName('pertanyaan')
        .setDescription('Tulis pertanyaanmu seputar server atau panduan RF Online : Absolute Zero')
        .setRequired(true)
        .setMaxLength(600)
    ),

  async execute(interaction) {
    try {
      // Jika AI_CHAT_CHANNEL_IDS diisi, batasi /ask hanya di channel tersebut
      const configuredChannels = getConfiguredAiChannelIds();
      if (configuredChannels.size > 0 && !configuredChannels.has(interaction.channelId)) {
        await interaction.reply({
          content: '⚠️ Command `/ask` hanya bisa digunakan di channel tanya-jawab / FAQ yang telah ditentukan.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const question = interaction.options.getString('pertanyaan', true).trim();
      const validation = validateAiQuestion(interaction.user.id, question);

      if (!validation.allowed) {
        logger.warn(`/ask blocked from ${interaction.user.tag} (${interaction.user.id}): ${validation.reason}`);
        await interaction.reply({
          content: validation.userMessage || '⚠️ Pertanyaan tidak dapat diproses oleh AI Assistant.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      // Defer lebih awal sebelum operasi async (checkRateLimit & Gemini API)
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const rateLimitKey = `ask-ai:${interaction.guildId || 'dm'}:${interaction.user.id}`;
      const allowedByCooldown = await checkRateLimit(
        rateLimitKey,
        ASK_COOLDOWN_ATTEMPTS,
        ASK_COOLDOWN_WINDOW_MS
      );

      if (!allowedByCooldown) {
        await interaction.editReply({
          content: '⏳ Kamu baru saja memakai `/ask`. Tunggu **60 detik** sebelum bertanya lagi ya.',
        });
        return;
      }

      const aiReply = await generateChannelChatReply({
        interaction,
        cleanQuestion: question,
        isDedicatedAiChannel: true,
      });

      if (!aiReply) {
        await interaction.editReply({
          content: '⚠️ Asisten AI sedang tidak dapat merespons saat ini (kemungkinan limit kuota atau gangguan sementara). Coba lagi beberapa saat lagi.',
        });
        return;
      }

      const guildName = interaction.guild?.name || 'RF Online : Absolute Zero';
      const aiEmbed = createEmbed({
        title: '🤖 AI Server Assistant',
        description: aiReply,
        color: 0x3498db,
      })
        .setFooter({
          text: guildName,
          iconURL: interaction.guild?.iconURL() || undefined,
        })
        .setTimestamp();

      await interaction.editReply({
        embeds: [aiEmbed],
      });
    } catch (error) {
      logger.error('Error executing /ask command:', error);
      const fallbackPayload = {
        content: '❌ Terjadi kesalahan saat memproses pertanyaan AI.',
        flags: MessageFlags.Ephemeral,
      };
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply({ content: fallbackPayload.content }).catch(() => {});
      } else {
        await interaction.reply(fallbackPayload).catch(() => {});
      }
    }
  },
};
