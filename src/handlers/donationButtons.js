import {
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  AttachmentBuilder,
  MessageFlags,
} from 'discord.js';
import QRCode from 'qrcode';
import { createEmbed, successEmbed } from '../utils/embeds.js';
import {
  createDonationTicket,
  closeDonationTicket,
  claimDonationTicket,
  unclaimDonationTicket,
  reopenDonationTicket,
  deleteDonationTicket,
  getUserDonationCount,
} from '../services/donation.js';
import { getGuildConfig } from '../services/config/guildConfig.js';
import { logDonationEvent } from '../utils/ticket/donationLogging.js';
import { logger } from '../utils/logger.js';
import { InteractionHelper } from '../utils/interactionHelper.js';
import { checkRateLimit } from '../utils/rateLimiter.js';
import { replyUserError, ErrorTypes, handleInteractionError, createError } from '../utils/errorHandler.js';
import { getDonationPermissionContext } from '../utils/ticket/donationPermissions.js';
import { getDonationTicketData, saveDonationTicketData } from '../utils/database.js';
import { generatePayoraQris, getPayoraQrisStatus, isPayoraPaidStatus } from '../services/payoraService.js';

const PAYPAL_TARGET = 'admin@domain-kamu.com'; // Ganti dengan email atau @paypal.me resmi kamu
const INVOICE_TIMEOUT_MS = 15 * 60 * 1000; // 15 menit

const STATUS_LIGHTS = {
  unpaid: '🔴',
  paid: '🟢',
  claimed: '🟡',
  done: '✅',
};

const agreedDonationMessages = new Set();
const agreedDonationChannels = new Set();
const submittedDonationForms = new Map();
const agreedTermsInteractions = new Map();
const savedDonationTranscripts = new Map();
const activeInvoiceTimers = new Map();

function clearInvoiceExpiryTimer(channelId) {
  const key = String(channelId || '');
  const existing = activeInvoiceTimers.get(key);
  if (existing) {
    clearTimeout(existing);
    activeInvoiceTimers.delete(key);
  }
}

function scheduleInvoiceExpiryTimer({ client, guild, channel, message, user, oldEmbed, durationMs = INVOICE_TIMEOUT_MS }) {
  if (!channel?.id) return;
  const key = String(channel.id);
  clearInvoiceExpiryTimer(key);

  const timer = setTimeout(async () => {
    activeInvoiceTimers.delete(key);
    try {
      const latestTicketData = await getDonationTicketData(guild.id, channel.id).catch(() => null);
      const paymentStatus = latestTicketData?.payment?.status;
      const fulfillmentStatus = latestTicketData?.fulfillment?.status;

      if (
        paymentStatus === 'paid' ||
        paymentStatus === 'confirmed' ||
        fulfillmentStatus === 'on_process' ||
        fulfillmentStatus === 'completed'
      ) {
        return;
      }

      if (message && oldEmbed) {
        const updatedFields = (oldEmbed.fields || []).map((f) =>
          f.name === 'Pembayaran'
            ? { name: 'Pembayaran', value: 'EXPIRED - Payment time limit exceeded', inline: false }
            : f
        );

        const expiredEmbed = applyServerBranding(
          createEmbed({
            title: 'Invoice Expired',
            description: `${oldEmbed.description || `Hello ${user}`}\n\nWaktu pembayaran telah habis. Invoice otomatis dibatalkan dan tiket akan dihapus.`,
            color: '#ED4245',
            fields: updatedFields,
          }),
          guild,
          '#ED4245'
        );

        await message.edit({
          embeds: [expiredEmbed],
          components: [],
        }).catch(() => {});
      }

      const botMember = guild.members?.me || (await guild.members?.fetchMe?.().catch(() => null));
      if (botMember) {
        await deleteDonationTicket(channel, botMember);
      } else {
        await channel.delete('Invoice expired (payment timeout)').catch(() => {});
      }
    } catch (err) {
      logger.error('Error handling automatic invoice expiration:', { channelId: channel.id, error: err.message });
    }
  }, durationMs);

  if (typeof timer.unref === 'function') {
    timer.unref();
  }
  activeInvoiceTimers.set(key, timer);
}

function hasAgreedDonationTerms(messageId, channelId) {
  if (messageId && agreedDonationMessages.has(String(messageId))) return true;
  if (channelId && agreedDonationChannels.has(String(channelId))) return true;
  return false;
}

function markDonationTermsAgreed(messageId, channelId) {
  if (messageId) agreedDonationMessages.add(String(messageId));
  if (channelId) agreedDonationChannels.add(String(channelId));
}

function applyServerBranding(embed, guild, color = '#57F287') {
  const brandName = guild?.name || 'RF Online : Absolute Zero';
  const brandIcon = guild?.iconURL() || undefined;

  if (embed && typeof embed.setColor === 'function') {
    embed.setColor(color);
  }
  if (embed && typeof embed.setFooter === 'function') {
    embed.setFooter({ text: brandName, iconURL: brandIcon });
  }
  if (embed && typeof embed.setTimestamp === 'function') {
    embed.setTimestamp();
  }
  return embed;
}

async function setChannelStatusLight(channel, stage) {
  const light = STATUS_LIGHTS[stage];
  if (!channel || !light || typeof channel.setName !== 'function' || !channel.name) return;

  const cleanedName = channel.name
    .replace(/^(🔴|🟢|🟡|✅|📌)[\s-]*/u, '')
    .trim();
  const baseName = cleanedName || channel.id;
  const targetName = `${light}-${baseName}`.slice(0, 100);

  if (channel.name === targetName) return;

  await channel.setName(targetName).catch((err) => {
    logger.warn('Failed to update channel status light:', { channelId: channel.id, targetName, error: err.message });
  });
}

async function captureChannelTranscript(channel, guild) {
  if (!channel?.messages?.fetch) return null;

  const fetched = await channel.messages.fetch({ limit: 100 }).catch(() => null);
  if (!fetched) return null;

  const messages = [...fetched.values()].reverse();
  const lines = [
    '====================================================',
    'TRANSCRIPT DONATION TICKET',
    `Server  : ${guild?.name || 'RF Online : Absolute Zero'}`,
    `Channel : #${channel.name} (${channel.id})`,
    `Exported: ${new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB`,
    '====================================================',
    '',
  ];

  for (const msg of messages) {
    const time = msg.createdAt.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
    const author = `${msg.author?.tag || 'Unknown'} (${msg.author?.id || '-'})`;
    lines.push(`[${time}] ${author}:`);
    if (msg.content) {
      lines.push(`  ${msg.content}`);
    }
    for (const emb of msg.embeds || []) {
      if (emb.title) lines.push(`  [Embed Title] ${emb.title}`);
      if (emb.description) lines.push(`  [Embed Desc] ${emb.description.replace(/\n/g, ' | ')}`);
      for (const f of emb.fields || []) {
        lines.push(`    - ${f.name}: ${f.value.replace(/\n/g, ' ')}`);
      }
    }
    for (const att of msg.attachments?.values() || []) {
      lines.push(`  [Attachment] ${att.name}: ${att.url}`);
    }
    lines.push('');
  }

  const content = lines.join('\n');
  const fileName = `transcript-${channel.name.replace(/[^\w-]+/g, '_') || channel.id}.txt`;

  savedDonationTranscripts.set(String(channel.id), {
    fileName,
    content,
    channelName: channel.name,
    createdAt: Date.now(),
  });

  return { fileName, content };
}

async function sendTranscriptButtonDm({ client, channel, ticketData, oldEmbed, transcriptData }) {
  if (!transcriptData) return;

  const candidateIds = [
    ticketData?.userId,
    ticketData?.creatorId,
    ticketData?.ownerId,
    ...(oldEmbed?.description?.match(/<@!?(\d+)>/g)?.map((m) => m.replace(/\D/g, '')) || []),
  ].filter(Boolean);

  const uniqueUserIds = [...new Set(candidateIds)];
  let targetUser = null;

  for (const uid of uniqueUserIds) {
    targetUser = await client.users.fetch(uid).catch(() => null);
    if (targetUser && !targetUser.bot) break;
  }

  if (!targetUser) return;

  const transcriptRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`donation_view_transcript:${channel.id}`)
      .setLabel('View Transcript')
      .setEmoji('📄')
      .setStyle(ButtonStyle.Secondary)
  );

  await targetUser.send({
    content: `📄 Arsip transkrip untuk tiket **#${channel.name}** telah siap. Klik tombol di bawah untuk melihat atau mengunduh transkrip percakapan:`,
    components: [transcriptRow],
  }).catch((err) => {
    logger.warn('Failed to send transcript button DM:', { userId: targetUser.id, error: err.message });
  });
}

function parseAmountNumber(rawText = '') {
  const cleaned = String(rawText).replace(/[^\
