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
        await deleteDonationTicket(channel, botMember).catch(() => {});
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

function buildTranscriptButtonRow(channelId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`donation_view_transcript:${channelId}`)
      .setLabel('View Transcript')
      .setEmoji('📄')
      .setStyle(ButtonStyle.Secondary)
  );
}

function parseAmountNumber(rawText = '') {
  const cleaned = String(rawText).replace(/[^\d]/g, '');
  const parsed = Number.parseInt(cleaned, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function formatIdr(amount) {
  return `Rp ${Number(amount || 0).toLocaleString('id-ID')}`;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractFieldValue(embed, fieldName, fallback = '-') {
  const found = embed?.fields?.find((f) => f.name === fieldName);
  if (found?.value?.trim()) {
    return found.value.replace(/`/g, '').trim();
  }

  const desc = embed?.description || '';
  const aliasMap = {
    'Package / Total': ['Paket / Nominal', 'Produk / Paket', 'Package / Total'],
    'In-Game Name / ID': ['In-Game Name / ID'],
    'Notes': ['Catatan', 'Notes'],
  };
  const labels = aliasMap[fieldName] || [fieldName];

  for (const label of labels) {
    const escaped = escapeRegExp(label);
    const inlineMatch = desc.match(new RegExp(`\\*\\*${escaped}:\\*\\*\\s*\`?([^\`\\n]+)\`?`));
    if (inlineMatch?.[1]?.trim()) return inlineMatch[1].trim();

    const blockMatch = desc.match(new RegExp(`\\*\\*${escaped}\\*\\*\\n\`?([^\`\\n]+)\`?`));
    if (blockMatch?.[1]?.trim()) return blockMatch[1].trim();
  }

  return fallback;
}

function extractPayoraVisuals(payoraData = {}) {
  const checkoutUrl =
    payoraData?.checkout_url ||
    payoraData?.payment_url ||
    payoraData?.qris_url ||
    payoraData?.url ||
    null;

  const transactionId =
    payoraData?.transaction_id ||
    payoraData?.trx_id ||
    payoraData?.id ||
    payoraData?.reference_id ||
    null;

  const apiTotal = parseAmountNumber(payoraData?.total_amount ?? payoraData?.amount ?? payoraData?.total);

  return { checkoutUrl, transactionId, apiTotal };
}

function extractPayoraQrPayload(payoraData = {}) {
  const candidates = [
    payoraData?.qr_image,
    payoraData?.qr_string,
    payoraData?.qris_string,
    payoraData?.qr_content,
    payoraData?.qr_code,
    payoraData?.qr,
    payoraData?.qr_url,
    payoraData?.image_url,
    payoraData?.qris_url,
  ].filter(Boolean);

  for (const val of candidates) {
    const str = String(val).trim();
    if (str.startsWith('data:image/')) {
      return { type: 'base64', value: str };
    }
    if (/^https?:\/\//i.test(str)) {
      return { type: 'url', value: str };
    }
    if (str.includes('000201') || str.length > 40) {
      return { type: 'raw', value: str };
    }
  }

  return null;
}

async function buildQrisAttachment(payoraData) {
  const qrPayload = extractPayoraQrPayload(payoraData);
  if (!qrPayload) return null;

  if (qrPayload.type === 'base64') {
    const base64Part = qrPayload.value.split(',')[1];
    if (!base64Part) return null;
    const buffer = Buffer.from(base64Part, 'base64');
    return new AttachmentBuilder(buffer, { name: 'qris.png' });
  }

  if (qrPayload.type === 'raw') {
    const buffer = await QRCode.toBuffer(qrPayload.value, {
      type: 'png',
      width: 400,
      margin: 2,
    });
    return new AttachmentBuilder(buffer, { name: 'qris.png' });
  }

  const res = await fetch(qrPayload.value);
  if (!res.ok) return null;
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('image')) return null;

  const arrayBuffer = await res.arrayBuffer();
  return new AttachmentBuilder(Buffer.from(arrayBuffer), { name: 'qris.png' });
}

function buildPaymentInvoiceEmbed({ interaction, oldEmbed, methodKey, payoraData = null, hasQrAttachment = false, expiresAtUnix }) {
  const isQris = methodKey === 'qris';
  const paymentLabel = isQris ? 'QRIS' : 'PayPal';
  const payoraInfo = isQris && payoraData ? extractPayoraVisuals(payoraData) : {};
  const orderId = payoraInfo.transactionId
    ? String(payoraInfo.transactionId)
    : `AZ-${interaction.channelId.slice(-6).toUpperCase()}-${Date.now().toString(36).toUpperCase()}`;

  const cachedForm = submittedDonationForms.get(String(interaction.channelId));
  const packageText = cachedForm?.packageAmount || extractFieldValue(oldEmbed, 'Package / Total');
  const notes = cachedForm?.notes || extractFieldValue(oldEmbed, 'Notes');

  const baseAmount = parseAmountNumber(packageText);
  const adminFee = 0;

  let totalTagihanText = packageText;
  if (isQris && payoraInfo.apiTotal) {
    totalTagihanText = formatIdr(payoraInfo.apiTotal);
  } else if (baseAmount !== null) {
    totalTagihanText = formatIdr(baseAmount + adminFee);
  }

  const deadlineUnix = expiresAtUnix || Math.floor((Date.now() + INVOICE_TIMEOUT_MS) / 1000);

  const instructionText = isQris
    ? [
        hasQrAttachment
          ? 'Scan QRIS di bawah dan bayar sesuai **Total tagihan**.'
          : 'Silakan bayar sesuai **Total tagihan**.',
        '',
        'Setelah membayar, klik **Cek Pembayaran** untuk verifikasi otomatis lewat PayOra.',
      ].join('\n')
    : `Kirim pembayaran ke PayPal **\`${PAYPAL_TARGET}\`** sesuai nominal **${packageText}** dengan catatan Order ID \`${orderId}\`, lalu klik **Confirm Donation**.`;

  const invoiceEmbed = applyServerBranding(createEmbed({
    title: 'Menunggu pembayaran',
    description: [
      `**Order ID / Trx ID:** \`${orderId}\``,
      '',
      '**Hello**',
      `${interaction.user}`,
      '',
      '**Produk / Paket**',
      `${packageText}${notes && notes !== '-' ? `\n*Catatan:* ${notes}` : ''}`,
    ].join('\n'),
    color: '#FEE75C',
    fields: [
      { name: 'Metode pembayaran', value: paymentLabel, inline: true },
      { name: 'Biaya pembayaran', value: formatIdr(adminFee), inline: true },
      { name: 'Total tagihan', value: `**${totalTagihanText}**`, inline: true },
      { name: `${paymentLabel} berlaku sampai`, value: `<t:${deadlineUnix}:F> (<t:${deadlineUnix}:R>)`, inline: false },
      {
        name: 'Pembayaran',
        value: isQris ? 'PayOra QRIS - PENDING' : 'PayPal - PENDING',
        inline: false,
      },
      {
        name: 'Petunjuk pembayaran',
        value: instructionText,
        inline: false,
      },
    ],
  }), interaction.guild, '#FEE75C');

  if (isQris && hasQrAttachment) {
    invoiceEmbed.setImage('attachment://qris.png');
  }

  return invoiceEmbed;
}

async function ensureGuildContext(interaction) {
  if (interaction.inGuild()) return true;
  if (!interaction.replied && !interaction.deferred) {
    await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'This action can only be used in a server.' });
  }
  return false;
}

async function assertDonationPermission(interaction, client, actionLabel, options = {}, timeoutMs = 4000) {
  const { allowTicketCreator = false } = options;

  let context;
  try {
    const contextPromise = getDonationPermissionContext({ client, interaction });
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Timeout')), timeoutMs)
    );
    context = await Promise.race([contextPromise, timeoutPromise]);
  } catch (error) {
    if (error.message === 'Timeout') {
      throw createError('Donation permission timeout', ErrorTypes.RATE_LIMIT, 'The permission check took too long. Please try again.');
    }
    throw createError('Donation permission check failed', ErrorTypes.UNKNOWN, `Failed to check permissions: ${error.message}`);
  }

  if (!context.ticketData) {
    throw createError('Not a donation ticket channel', ErrorTypes.VALIDATION, 'This action can only be used in a valid donation ticket channel.');
  }

  const allowed = allowTicketCreator ? context.canCloseTicket : context.canManageTicket;
  if (!allowed) {
    const permissionMessage = allowTicketCreator
      ? 'You must have **Manage Channels**, the configured **Donation Staff Role**, or be the **ticket creator**.'
      : 'You must have **Manage Channels** or the configured **Donation Staff Role**.';
    throw createError('Donation permission denied', ErrorTypes.PERMISSION, `${permissionMessage}\n\nYou cannot ${actionLabel}.`);
  }

  return context;
}

async function safeSendInteractionReply(interaction, payload) {
  try {
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply(payload).catch(() => {});
    } else {
      await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral }).catch(() => {});
    }
  } catch {}
}

function buildWelcomeActionRow({ formSubmitted = false, orderConfirmed = false } = {}) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('donation_terms')
      .setLabel('Terms & Conditions')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('donation_open_form')
      .setLabel(formSubmitted ? 'Edit Formulir' : 'Fill Donation Form')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId('donation_confirm_order')
      .setLabel('Konfirmasi')
      .setStyle(ButtonStyle.Success)
      .setDisabled(!formSubmitted || orderConfirmed),
    new ButtonBuilder()
      .setCustomId('donation_close')
      .setLabel('Cancel')
      .setStyle(ButtonStyle.Danger)
      .setEmoji('🔒'),
  );
}

function buildPaymentSelectionRow(welcomeMessageId = '') {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`donation_select_payment:${welcomeMessageId}:qris`)
      .setLabel('QRIS')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`donation_select_payment:${welcomeMessageId}:paypal`)
      .setLabel('PayPal')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`donation_open_form:${welcomeMessageId}`)
      .setLabel('Edit Formulir')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`donation_cancel_invoice:${welcomeMessageId}`)
      .setLabel('Cancel Invoice')
      .setStyle(ButtonStyle.Danger),
  );
}

function buildConfirmDonationRow(welcomeMessageId = '', { showCheckPayment = false } = {}) {
  const buttons = [];

  if (showCheckPayment) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId('donation_check_payment')
        .setLabel('Cek Pembayaran')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId('donation_check_payment:dev')
        .setLabel('Test Paid (Dev)')
        .setStyle(ButtonStyle.Secondary),
    );
  } else {
    buttons.push(
      new ButtonBuilder()
        .setCustomId('donation_confirm_order')
        .setLabel('Confirm Donation')
        .setStyle(ButtonStyle.Success),
    );
  }

  buttons.push(
    new ButtonBuilder()
      .setCustomId(`donation_cancel_invoice:${welcomeMessageId}`)
      .setLabel('Cancel Invoice')
      .setStyle(ButtonStyle.Danger),
  );

  return new ActionRowBuilder().addComponents(buttons);
}

function buildStaffProcessRow({ claimed = false, completed = false } = {}) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('donation_order_claim')
      .setLabel('Staff: PROSES')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(claimed || completed),
    new ButtonBuilder()
      .setCustomId('donation_order_complete')
      .setLabel('Staff: SELESAI')
      .setStyle(ButtonStyle.Success)
      .setDisabled(!claimed || completed),
  );
}

const createDonationHandler = {
  name: 'create_donation',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const rateLimitKey = `${interaction.user.id}:create_donation`;
      const allowed = await checkRateLimit(rateLimitKey, 3, 60000);
      if (!allowed) {
        await replyUserError(interaction, { type: ErrorTypes.RATE_LIMIT, message: 'You are creating tickets too quickly. Please wait a minute and try again.' });
        return;
      }

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      const config = await getGuildConfig(client, interaction.guildId);
      const maxTicketsPerUser = config.maxDonationsPerUser || 3;
      const currentTicketCount = await getUserDonationCount(interaction.guildId, interaction.user.id);

      if (currentTicketCount >= maxTicketsPerUser) {
        return await replyUserError(interaction, {
          type: ErrorTypes.UNKNOWN,
          message: `You have reached the maximum number of open tickets (${maxTicketsPerUser}).\n\nPlease close your existing tickets before creating a new one.\n\n**Current Tickets:** ${currentTicketCount}/${maxTicketsPerUser}`,
        });
      }

      const categoryId = config.donationCategoryId || null;

      const { channel } = await createDonationTicket(
        interaction.guild,
        interaction.member,
        categoryId,
        'Waiting for user to submit donation form'
      );

      if (channel) {
        await setChannelStatusLight(channel, 'unpaid');
        const staffMention = config.donationStaffRoleId ? ` <@&${config.donationStaffRoleId}>` : '';

        const welcomeEmbed = applyServerBranding(createEmbed({
          title: 'Donation Ticket',
          description: [
            'Welcome! Before your donation is processed:',
            '',
            '1. Read **Terms & Conditions**, then press **I Agree**.',
            '2. Press **Fill Donation Form** and complete the required details.',
            '3. Press **Konfirmasi** to continue to payment.',
          ].join('\n'),
          color: '#57F287',
        }), interaction.guild, '#57F287');

        await channel.send({
          content: `${interaction.user}${staffMention}`,
          embeds: [welcomeEmbed],
          components: [buildWelcomeActionRow({ formSubmitted: false, orderConfirmed: false })],
          allowedMentions: config.donationStaffRoleId
            ? { roles: [config.donationStaffRoleId], users: [interaction.user.id] }
            : { users: [interaction.user.id] },
        }).catch(() => {});
      }

      const createdEmbed = applyServerBranding(
        successEmbed(
          'Donation Ticket Created',
          `Your donation ticket has been created in ${channel}!\nPlease follow the steps inside the channel.`
        ),
        interaction.guild,
        '#57F287'
      );

      await safeSendInteractionReply(interaction, {
        content: null,
        components: [],
        embeds: [createdEmbed],
      });
    } catch (error) {
      await handleInteractionError(interaction, error, { type: 'button', handler: 'donation', customId: interaction.customId });
    }
  },
};

const donationTermsHandler = {
  name: 'donation_terms',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const config = await getGuildConfig(client, interaction.guildId);
      const customTerms = (config.donationTermsMessage || config.ticketAutoMsgDonation)?.trim();

      const termsEmbed = applyServerBranding(createEmbed({
        title: 'Terms & Conditions',
        description: customTerms || [
          'TERMS & CONDITIONS - DONATION',
          '',
          '1. All donations are voluntary to support server maintenance and development.',
          '2. Processed donations are non-refundable.',
          '3. Ensure your In-Game Name (IGN) / Account ID and package details are correct.',
          '4. Only transfer to official payment channels provided in this ticket.',
        ].join('\n'),
        color: '#57F287',
      }), interaction.guild, '#57F287');

      const agreeRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`donation_terms_agree:${interaction.message.id}`)
          .setLabel('I Agree')
          .setStyle(ButtonStyle.Success)
      );

      await interaction.reply({
        embeds: [termsEmbed],
        components: [agreeRow],
        flags: MessageFlags.Ephemeral,
      });
    } catch (error) {
      logger.error('Error showing donation terms:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Failed to display Terms & Conditions.' });
      }
    }
  },
};

const donationTermsAgreeHandler = {
  name: 'donation_terms_agree',
  async execute(interaction, client, args) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const welcomeMessageId = args?.[0] || interaction.customId.split(':')[1];
      markDonationTermsAgreed(welcomeMessageId, interaction.channelId);

      const agreedEmbed = applyServerBranding(
        successEmbed(
          'Terms & Conditions Agreed',
          'Thank you! You can now press **Fill Donation Form**.'
        ),
        interaction.guild,
        '#57F287'
      );

      await interaction.update({
        embeds: [agreedEmbed],
        components: [],
      }).catch(() => {});

      agreedTermsInteractions.set(`${interaction.channelId}:${interaction.user.id}`, interaction);
    } catch (error) {
      logger.error('Error agreeing donation terms:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Failed to record your agreement.' });
      }
    }
  },
};

const openDonationFormHandler = {
  name: 'donation_open_form',
  async execute(interaction, client, args) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const isEditFlow = Boolean(args?.[0] || interaction.customId.includes(':'));
      const welcomeMessageId = args?.[0] || interaction.customId.split(':')[1] || interaction.message?.id;

      if (!isEditFlow && !hasAgreedDonationTerms(welcomeMessageId, interaction.channelId)) {
        await interaction.reply({
          content: 'Please Read Terms & Conditions, then press **I Agree**.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const modal = new ModalBuilder()
        .setCustomId(`donation_form_modal:${welcomeMessageId || ''}`)
        .setTitle('Donation Form');

      const ignInput = new TextInputBuilder()
        .setCustomId('ign')
        .setLabel('In-Game Name (IGN) / Account ID')
        .setStyle(TextInputStyle.Short)
        .setPlaceholder('Enter your character name or account ID...')
        .setRequired(true)
        .setMaxLength(100);

      const packageInput = new TextInputBuilder()
        .setCustomId('package_amount')
        .setLabel('Donation Package / Amount')
        .setStyle(TextInputStyle.Short)
        .setPlaceholder('Example: VIP Package / 50000...')
        .setRequired(true)
        .setMaxLength(150);

      const notesInput = new TextInputBuilder()
        .setCustomId('notes')
        .setLabel('Additional Notes (Optional)')
        .setStyle(TextInputStyle.Paragraph)
        .setPlaceholder('Any extra notes for admin/staff...')
        .setRequired(false)
        .setMaxLength(500);

      modal.addComponents(
        new ActionRowBuilder().addComponents(ignInput),
        new ActionRowBuilder().addComponents(packageInput),
        new ActionRowBuilder().addComponents(notesInput),
      );

      await interaction.showModal(modal);
    } catch (error) {
      logger.error('Error opening donation form modal:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Failed to open the donation form.' });
      }
    }
  },
};

const donationFormModalHandler = {
  name: 'donation_form_modal',
  async execute(interaction, client, args) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      await interaction.deferUpdate().catch(() => {});

      const termsInteractionKey = `${interaction.channelId}:${interaction.user.id}`;
      const previousTermsInteraction = agreedTermsInteractions.get(termsInteractionKey);
      if (previousTermsInteraction) {
        await previousTermsInteraction.deleteReply().catch(() => {});
        agreedTermsInteractions.delete(termsInteractionKey);
      }

      const ign = interaction.fields.getTextInputValue('ign').trim();
      const packageAmount = interaction.fields.getTextInputValue('package_amount').trim();
      const notes = interaction.fields.getTextInputValue('notes')?.trim() || '-';

      const welcomeMessageId = args?.[0] || interaction.customId.split(':')[1] || '';
      if (welcomeMessageId && interaction.channel) {
        const welcomeMsg = await interaction.channel.messages.fetch(welcomeMessageId).catch(() => null);
        if (welcomeMsg) {
          await welcomeMsg.edit({
            components: [buildWelcomeActionRow({ formSubmitted: true, orderConfirmed: false })],
          }).catch(() => {});
        }
      }

      await setChannelStatusLight(interaction.channel, 'unpaid');

      const orderSummaryEmbed = applyServerBranding(createEmbed({
        title: '📋 Formulir pesanan diterima',
        description: [
          '**Pembeli**',
          `${interaction.user}`,
          '**In-Game Name / ID**',
          `${ign}`,
          '**Paket / Nominal**',
          `${packageAmount}`,
          '**Catatan**',
          `${notes}`,
        ].join('\n'),
        color: '#FEE75C',
      }), interaction.guild, '#FEE75C');

      const recentMessages = await interaction.channel.messages.fetch({ limit: 15 }).catch(() => null);
      const existingSummaryMsg = recentMessages?.find((m) =>
        m.embeds?.[0]?.description?.includes('**Pembeli**') &&
        m.embeds?.[0]?.description?.includes('**Paket / Nominal**')
      );
      const existingPaymentMsg = recentMessages?.find((m) =>
        m.embeds?.[0]?.title?.includes('Pilih Metode Pembayaran')
      );

      let sentSummaryMsg = existingSummaryMsg;
      if (existingPaymentMsg) {
        const updatedChooseEmbed = applyServerBranding(createEmbed({
          title: '💳 Pilih Metode Pembayaran',
          description: [
            `Halo ${interaction.user}, pesanan kamu telah diperbarui!`,
            '',
            `**In-Game Name / ID:** \`${ign}\``,
            `**Paket / Nominal:** \`${packageAmount}\``,
            `**Catatan:** ${notes}`,
            '',
            'Silakan pilih metode pembayaran yang tersedia di bawah ini untuk melanjutkan ke proses invoice:',
            '• **QRIS** — Pembayaran instan & verifikasi otomatis',
            '• **PayPal** — Pembayaran internasional',
          ].join('\n'),
          color: '#57F287',
        }), interaction.guild, '#57F287');

        await existingPaymentMsg.edit({
          embeds: [updatedChooseEmbed],
          components: [buildPaymentSelectionRow(welcomeMessageId)],
        }).catch(() => {});
        sentSummaryMsg = existingPaymentMsg;
      } else if (existingSummaryMsg) {
        await existingSummaryMsg.edit({
          embeds: [orderSummaryEmbed],
          components: [],
        }).catch(() => {});
      } else {
        sentSummaryMsg = await interaction.channel.send({
          embeds: [orderSummaryEmbed],
        }).catch(() => null);
      }

      submittedDonationForms.set(String(interaction.channelId), {
        ign,
        packageAmount,
        notes,
        summaryMessageId: sentSummaryMsg?.id || null,
      });
    } catch (error) {
      logger.error('Error submitting donation form modal:', error);
    }
  },
};

const donationSelectPaymentHandler = {
  name: 'donation_select_payment',
  async execute(interaction, client, args) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const parts = interaction.customId.split(':');
      const welcomeMessageId = args?.[0] ?? parts[1] ?? '';
      const methodKey = (args?.[1] ?? parts[2] ?? '').toLowerCase();

      if (methodKey !== 'qris' && methodKey !== 'paypal') {
        await replyUserError(interaction, {
          type: ErrorTypes.VALIDATION,
          message: 'Invalid payment method selection. Please choose **QRIS** or **PayPal**.',
        });
        return;
      }

      const oldEmbed = interaction.message?.embeds?.[0];
      if (!oldEmbed) {
        await interaction.deferUpdate().catch(() => {});
        return;
      }

      let payoraData = null;
      let qrAttachment = null;
      const expiresAtUnix = Math.floor((Date.now() + INVOICE_TIMEOUT_MS) / 1000);

      if (methodKey === 'qris') {
        const cachedForm = submittedDonationForms.get(String(interaction.channelId));
        const packageText = cachedForm?.packageAmount || extractFieldValue(oldEmbed, 'Package / Total', '');
        const numericAmount = parseAmountNumber(packageText);

        if (!numericAmount) {
          await replyUserError(interaction, {
            type: ErrorTypes.VALIDATION,
            message: 'Nominal pada **Paket / Nominal** belum terbaca sebagai angka. Klik **Edit Formulir** dan sertakan nominal angka (contoh: `50000`).',
          });
          return;
        }

        await interaction.deferUpdate().catch(() => {});
        payoraData = await generatePayoraQris(numericAmount);
        qrAttachment = await buildQrisAttachment(payoraData);
        const { transactionId } = extractPayoraVisuals(payoraData);

        const ticketData = await getDonationTicketData(interaction.guildId, interaction.channelId).catch(() => null);
        if (ticketData && transactionId) {
          ticketData.payment = {
            provider: 'payora',
            method: 'qris',
            transactionId: String(transactionId),
            amount: numericAmount,
            status: 'pending',
            expiresAt: new Date(expiresAtUnix * 1000).toISOString(),
            createdAt: new Date().toISOString(),
          };
          await saveDonationTicketData(interaction.guildId, interaction.channelId, ticketData).catch(() => {});
        }
      } else {
        const ticketData = await getDonationTicketData(interaction.guildId, interaction.channelId).catch(() => null);
        if (ticketData) {
          ticketData.payment = {
            provider: 'paypal',
            method: 'paypal',
            status: 'pending',
            expiresAt: new Date(expiresAtUnix * 1000).toISOString(),
            createdAt: new Date().toISOString(),
          };
          await saveDonationTicketData(interaction.guildId, interaction.channelId, ticketData).catch(() => {});
        }
      }

      await setChannelStatusLight(interaction.channel, 'unpaid');

      const invoiceEmbed = buildPaymentInvoiceEmbed({
        interaction,
        oldEmbed,
        methodKey,
        payoraData,
        hasQrAttachment: Boolean(qrAttachment),
        expiresAtUnix,
      });

      const payload = {
        embeds: [invoiceEmbed],
        files: qrAttachment ? [qrAttachment] : [],
        components: [buildConfirmDonationRow(welcomeMessageId, { showCheckPayment: methodKey === 'qris' })],
      };

      if (interaction.deferred) {
        await interaction.editReply(payload).catch(() => {});
      } else {
        await interaction.update(payload).catch(() => {});
      }

      scheduleInvoiceExpiryTimer({
        client,
        guild: interaction.guild,
        channel: interaction.channel,
        message: interaction.message,
        user: interaction.user,
        oldEmbed: invoiceEmbed,
        durationMs: INVOICE_TIMEOUT_MS,
      });
    } catch (error) {
      logger.error('Error selecting donation payment method:', error);
      if (interaction.deferred) {
        await safeSendInteractionReply(interaction, {
          embeds: [
            applyServerBranding(
              createEmbed({
                title: 'Payment Generation Failed',
                description: `Gagal membuat transaksi pembayaran: ${error.message}`,
                color: '#ED4245',
              }),
              interaction.guild,
              '#ED4245'
            ),
          ],
          files: [],
        });
      } else if (!interaction.replied) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: `Failed to update payment method: ${error.message}` });
      }
    }
  },
};

const donationCheckPaymentHandler = {
  name: 'donation_check_payment',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const isSimulated =
        interaction.customId === 'donation_simulate_paid' ||
        interaction.customId === 'donation_check_payment:dev';
      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      const ticketData = await getDonationTicketData(interaction.guildId, interaction.channelId).catch(() => null);
      const transactionId = ticketData?.payment?.transactionId || (isSimulated ? `DEV-${Date.now().toString(36).toUpperCase()}` : null);

      if (!transactionId) {
        await safeSendInteractionReply(interaction, {
          embeds: [
            applyServerBranding(
              createEmbed({
                title: 'Transaction Not Found',
                description: 'ID transaksi PayOra tidak ditemukan pada tiket ini. Silakan klik tombol **QRIS** lagi untuk membuat invoice baru.',
                color: '#ED4245',
              }),
              interaction.guild,
              '#ED4245'
            ),
          ],
        });
        return;
      }

      let paid = isSimulated;
      if (!isSimulated) {
        const statusData = await getPayoraQrisStatus(transactionId);
        paid = isPayoraPaidStatus(statusData);

        if (!paid) {
          const currentStatus = String(
            statusData?.status ?? statusData?.transaction_status ?? 'pending'
          ).toUpperCase();

          await safeSendInteractionReply(interaction, {
            embeds: [
              applyServerBranding(
                createEmbed({
                  title: 'Pembayaran Belum Diterima',
                  description: `Status transaksi \`${transactionId}\` saat ini masih **${currentStatus}**. Silakan selesaikan pembayaran lalu klik **Cek Pembayaran** kembali.`,
                  color: '#FEE75C',
                }),
                interaction.guild,
                '#FEE75C'
              ),
            ],
          });
          return;
        }
      }

      clearInvoiceExpiryTimer(interaction.channelId);

      if (ticketData) {
        ticketData.payment = {
          ...ticketData.payment,
          status: 'paid',
          paidAt: new Date().toISOString(),
        };
        ticketData.fulfillment = {
          ...(ticketData.fulfillment || {}),
          status: 'paid',
        };
        await saveDonationTicketData(interaction.guildId, interaction.channelId, ticketData).catch(() => {});
      }
      await setChannelStatusLight(interaction.channel, 'paid');

      const oldEmbed = interaction.message?.embeds?.[0];
      if (oldEmbed && interaction.message) {
        const updatedFields = oldEmbed.fields.map((f) =>
          f.name === 'Pembayaran'
            ? { name: 'Pembayaran', value: `PayOra QRIS - PAID (${transactionId})`, inline: false }
            : f
        );

        const paidEmbed = applyServerBranding(
          createEmbed({
            title: 'Pembayaran Diterima — Menunggu Diproses Staff',
            description: `${oldEmbed.description || `Hello ${interaction.user}`}\n\nPembayaran QRIS telah terverifikasi. Tiket dibiarkan terbuka; staf silakan klik **Staff: PROSES** untuk memproses lalu **Staff: SELESAI** setelah donasi dikirim.`,
            color: '#57F287',
            fields: updatedFields,
          }),
          interaction.guild,
          '#57F287'
        );

        await interaction.message.edit({
          embeds: [paidEmbed],
          components: [buildStaffProcessRow({ claimed: false, completed: false })],
        }).catch(() => {});
      }

      const config = await getGuildConfig(client, interaction.guildId).catch(() => ({}));
      const staffMention = config.donationStaffRoleId ? `<@&${config.donationStaffRoleId}> ` : '';
      await interaction.channel.send({
        content: `${staffMention}Pembayaran QRIS untuk ${interaction.user} (\`${transactionId}\`) sudah **LUNAS**. Silakan tunggu staff untuk mulai memproses donasi.`,
        allowedMentions: config.donationStaffRoleId
          ? { roles: [config.donationStaffRoleId], users: [interaction.user.id] }
          : { users: [interaction.user.id] },
      }).catch(() => {});

      await safeSendInteractionReply(interaction, {
        embeds: [
          applyServerBranding(
            successEmbed('Pembayaran Terverifikasi', `Transaksi \`${transactionId}\` sudah **LUNAS**. Silakan tunggu staff untuk mulai memproses donasi.`),
            interaction.guild,
            '#57F287'
          ),
        ],
      });
    } catch (error) {
      logger.error('Error checking PayOra payment status:', error);
      await safeSendInteractionReply(interaction, {
        embeds: [
          applyServerBranding(
            createEmbed({
              title: 'Gagal Mengecek Pembayaran',
              description: error.userMessage || error.message || 'Gagal mengecek status pembayaran.',
              color: '#ED4245',
            }),
            interaction.guild,
            '#ED4245'
          ),
        ],
      });
    }
  },
};

const donationOrderClaimHandler = {
  name: 'donation_order_claim',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      if (!interaction.deferred && !interaction.replied) {
        await interaction.deferUpdate().catch(async () => {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral }).catch(() => {});
        });
      }

      const config = await getGuildConfig(client, interaction.guildId).catch(() => ({}));
      const hasStaffRole = config?.donationStaffRoleId
        ? interaction.member?.roles?.cache?.has(config.donationStaffRoleId)
        : false;
      const hasManageChannels =
        interaction.memberPermissions?.has('ManageChannels') ||
        interaction.memberPermissions?.has('Administrator');

      if (!hasStaffRole && !hasManageChannels) {
        await assertDonationPermission(interaction, client, 'claim donation processing', {}, 4000);
      }

      clearInvoiceExpiryTimer(interaction.channelId);

      const ticketData = await getDonationTicketData(interaction.guildId, interaction.channelId).catch(() => null);
      if (ticketData) {
        ticketData.fulfillment = {
          ...(ticketData.fulfillment || {}),
          status: 'on_process',
          claimedBy: interaction.user.id,
          claimedAt: new Date().toISOString(),
        };
        await saveDonationTicketData(interaction.guildId, interaction.channelId, ticketData).catch((err) => {
          logger.warn('Failed saving claimed ticket data:', { channelId: interaction.channelId, error: err.message });
        });
      }

      const oldEmbed = interaction.message?.embeds?.[0];
      if (oldEmbed && interaction.message) {
        const updatedEmbed = applyServerBranding(
          createEmbed({
            title: 'Donasi Sedang Diproses',
            description: `${oldEmbed.description || ''}\n\nSedang diproses oleh ${interaction.user} (**ON PROCESS**). Klik **Staff: SELESAI** setelah donasi dikirim.`,
            color: '#FEE75C',
            fields: oldEmbed.fields,
          }),
          interaction.guild,
          '#FEE75C'
        );

        await interaction.message.edit({
          embeds: [updatedEmbed],
          files: [],
          attachments: [],
          components: [buildStaffProcessRow({ claimed: true, completed: false })],
        }).catch((err) => {
          logger.warn('Failed editing claim message:', { channelId: interaction.channelId, error: err.message });
        });
      }

      setChannelStatusLight(interaction.channel, 'claimed').catch(() => {});

      await interaction.channel?.send({
        content: `Donasi sedang diproses (**ON PROCESS**) oleh ${interaction.user}.`,
      }).catch(() => {});

      await interaction.followUp({
        embeds: [
          applyServerBranding(
            successEmbed('Order Diproses', 'Kamu telah mengambil proses donasi ini (**ON PROCESS**). Tombol **Staff: SELESAI** sekarang aktif.'),
            interaction.guild,
            '#FEE75C'
          ),
        ],
        flags: MessageFlags.Ephemeral,
      }).catch(() => {});
    } catch (error) {
      logger.error('Error claiming donation order:', error);
      await interaction.followUp({
        embeds: [
          applyServerBranding(
            createEmbed({
              title: 'Gagal Memproses Donasi',
              description: error.userMessage || error.message || 'Terjadi kesalahan saat memproses donasi.',
              color: '#ED4245',
            }),
            interaction.guild,
            '#ED4245'
          ),
        ],
        flags: MessageFlags.Ephemeral,
      }).catch(() => {});
    }
  },
};

const donationOrderCompleteHandler = {
  name: 'donation_order_complete',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      if (!interaction.deferred && !interaction.replied) {
        await interaction.deferUpdate().catch(() => {});
      }

      const config = await getGuildConfig(client, interaction.guildId).catch(() => ({}));
      const hasStaffRole = config?.donationStaffRoleId
        ? interaction.member?.roles?.cache?.has(config.donationStaffRoleId)
        : false;
      const hasManageChannels =
        interaction.memberPermissions?.has('ManageChannels') ||
        interaction.memberPermissions?.has('Administrator');

      if (!hasStaffRole && !hasManageChannels) {
        await assertDonationPermission(interaction, client, 'complete donation processing', {}, 4000);
      }

      clearInvoiceExpiryTimer(interaction.channelId);

      // 1. Ubah ikon channel jadi centang hijau (✅), update embed utama, & matikan tombol
      setChannelStatusLight(interaction.channel, 'done').catch(() => {});

      const oldEmbed = interaction.message?.embeds?.[0];
      if (oldEmbed && interaction.message) {
        const completedEmbed = applyServerBranding(
          createEmbed({
            title: 'Donasi Selesai Dikirim',
            description: `${oldEmbed.description || ''}\n\nDonasi telah dikirim dan ditandai **Staff: SELESAI** oleh ${interaction.user}.`,
            color: '#57F287',
            fields: oldEmbed.fields,
          }),
          interaction.guild,
          '#57F287'
        );

        await interaction.message.edit({
          embeds: [completedEmbed],
          components: [buildStaffProcessRow({ claimed: true, completed: true })],
        }).catch(() => {});
      }

      // 2. Simpan DB & simpan transkrip ke memori untuk tombol View Transcript
      const ticketData = await getDonationTicketData(interaction.guildId, interaction.channelId).catch(() => null);
      if (ticketData) {
        ticketData.status = 'closed';
        ticketData.closedBy = interaction.user.id;
        ticketData.closedAt = new Date().toISOString();
        ticketData.closeReason = 'done';
        ticketData.fulfillment = {
          ...(ticketData.fulfillment || {}),
          status: 'completed',
          completedBy: interaction.user.id,
          completedAt: new Date().toISOString(),
        };
        await saveDonationTicketData(interaction.guildId, interaction.channelId, ticketData).catch(() => {});
      }

      const transcriptData = await captureChannelTranscript(interaction.channel, interaction.guild).catch(() => null);
      const transcriptRow = buildTranscriptButtonRow(interaction.channel.id);

      // 3. Kirim DM penutupan (tombol View Transcript saja) & DM Survey Feedback ke donor
      const donorId =
        ticketData?.userId ||
        oldEmbed?.description?.match(/<@!?(\d+)>/)?.[1] ||
        interaction.user.id;

      const ticketCreator = await client.users.fetch(donorId).catch(() => null);
      if (ticketCreator) {
        const dmEmbed = applyServerBranding(
          createEmbed({
            title: '💎 Your Donation Ticket Has Been Closed',
            description: [
              `Your donation ticket **${interaction.channel.name}** has been completed and closed.`,
              '',
              `**Status:** Selesai (Done)`,
              `**Completed by:** ${interaction.user.tag}`,
              `**Closed at:** <t:${Math.floor(Date.now() / 1000)}:F>`,
              '',
              'Thank you for your support! Klik tombol **View Transcript** di bawah untuk melihat atau mengunduh arsip percakapan.',
            ].join('\n'),
            color: '#57F287',
            footer: { text: `Donation Ticket ID: ${ticketData?.id || interaction.channel.id}` },
          }),
          interaction.guild,
          '#57F287'
        );

        await ticketCreator.send({
          embeds: [dmEmbed],
          components: [transcriptRow],
        }).catch((dmError) => {
          logger.warn(`Could not send completion DM to user ${donorId}: ${dmError.message}`);
        });

        const feedbackEmbed = applyServerBranding(
          createEmbed({
            title: '⭐ How was your donation experience?',
            description: `We'd love to know how we did with **${interaction.channel.name}**.\nSelect a rating below — it only takes a second!`,
            color: '#F1C40F',
          }),
          interaction.guild,
          '#F1C40F'
        );

        const base = `donation_feedback:${interaction.guildId}:${interaction.channelId}`;
        const starsRow = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`${base}:1`).setLabel('⭐ 1').setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId(`${base}:2`).setLabel('⭐ 2').setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId(`${base}:3`).setLabel('⭐ 3').setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId(`${base}:4`).setLabel('⭐ 4').setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId(`${base}:5`).setLabel('⭐ 5').setStyle(ButtonStyle.Primary),
        );
        const declineRow = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId(`donation_feedback_comment:${interaction.guildId}:${interaction.channelId}`)
            .setLabel('✍️ Add Comment')
            .setStyle(ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(`donation_feedback_decline:${interaction.guildId}:${interaction.channelId}`)
            .setLabel('❌ No thanks')
            .setStyle(ButtonStyle.Secondary),
        );

        await ticketCreator.send({
          embeds: [feedbackEmbed],
          components: [starsRow, declineRow],
        }).catch((feedbackError) => {
          logger.warn(`Could not send feedback survey to user ${donorId}: ${feedbackError.message}`);
        });
      }

      // 4. Kirim transkrip ke channel log admin jika dikonfigurasi
      if (transcriptData && config?.donationTranscriptChannelId) {
        const transcriptChannel = await client.channels.fetch(config.donationTranscriptChannelId).catch(() => null);
        if (transcriptChannel?.isSendable?.()) {
          const logAttachment = new AttachmentBuilder(Buffer.from(transcriptData.content, 'utf-8'), {
            name: transcriptData.fileName,
          });
          await transcriptChannel.send({
            content: `📄 Transcript tiket **#${interaction.channel.name}** diselesaikan oleh ${interaction.user}`,
            files: [logAttachment],
          }).catch(() => {});
        }
      }

      // 5. Kirim notifikasi penutupan 3 detik lalu langsung hapus channel
      const closingEmbed = applyServerBranding(
        createEmbed({
          title: '✅ Donasi Selesai',
          description: `Pesanan telah diselesaikan oleh ${interaction.user}.\nTranskrip & ringkasan telah dikirim ke DM.\n\n**Tiket ini akan tertutup otomatis dalam 3 detik...**`,
          color: '#57F287',
        }),
        interaction.guild,
        '#57F287'
      );

      await interaction.channel?.send({
        embeds: [closingEmbed],
      }).catch(() => {});

      await new Promise((resolve) => setTimeout(resolve, 3000));
      await interaction.channel?.delete('Donation completed').catch((err) => {
        logger.error('Failed to delete ticket channel on complete:', { channelId: interaction.channelId, error: err.message });
      });
    } catch (error) {
      logger.error('Error completing donation order:', error);
      await interaction.followUp({
        embeds: [
          applyServerBranding(
            createEmbed({
              title: 'Gagal Menyelesaikan Donasi',
              description: error.userMessage || error.message || 'Terjadi kesalahan saat menandai donasi selesai.',
              color: '#ED4245',
            }),
            interaction.guild,
            '#ED4245'
          ),
        ],
        flags: MessageFlags.Ephemeral,
      }).catch(() => {});
    }
  },
};

const donationViewTranscriptHandler = {
  name: 'donation_view_transcript',
  async execute(interaction, _client, args) {
    try {
      const channelId = args?.[0] || interaction.customId.split(':')[1] || interaction.channelId;
      const stored = savedDonationTranscripts.get(String(channelId));

      if (!stored) {
        await interaction.reply({
          content: 'Transkrip tidak ditemukan atau bot baru saja restart. Silakan hubungi staf untuk arsip transkrip.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const attachment = new AttachmentBuilder(Buffer.from(stored.content, 'utf-8'), {
        name: stored.fileName,
      });

      await interaction.reply({
        content: `📄 Berikut transkrip untuk **#${stored.channelName}**:`,
        files: [attachment],
        flags: MessageFlags.Ephemeral,
      });
    } catch (error) {
      logger.error('Error viewing donation transcript:', error);
    }
  },
};

const donationCancelInvoiceHandler = {
  name: 'donation_cancel_invoice',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'cancel this donation invoice', { allowTicketCreator: true }, 4000);
      clearInvoiceExpiryTimer(interaction.channelId);

      const oldEmbed = interaction.message?.embeds?.[0];

      if (oldEmbed) {
        const updatedFields = oldEmbed.fields.map((f) =>
          f.name === 'Pembayaran'
            ? { name: 'Pembayaran', value: 'CANCELLED - Cancelled by user', inline: false }
            : f
        );

        const cancelledEmbed = applyServerBranding(createEmbed({
          title: 'Invoice Cancelled',
          description: `${oldEmbed.description || `Hello ${interaction.user}`}\n\nInvoice cancelled by ${interaction.user}. This ticket channel will be deleted shortly.`,
          color: '#ED4245',
          fields: updatedFields,
        }), interaction.guild, '#ED4245');

        await interaction.update({
          embeds: [cancelledEmbed],
          components: [],
        }).catch(() => {});
      } else {
        await interaction.deferUpdate().catch(() => {});
      }

      await deleteDonationTicket(interaction.channel, interaction.member).catch(() => {});
    } catch (error) {
      logger.error('Error cancelling donation invoice and deleting channel:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Failed to cancel invoice and delete ticket channel.' });
      }
    }
  },
};

const donationConfirmOrderHandler = {
  name: 'donation_confirm_order',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;

      const config = await getGuildConfig(client, interaction.guildId).catch(() => ({}));
      const clickedEmbed = interaction.message?.embeds?.[0];

      const isWelcomeMessage = interaction.message?.components?.some((row) =>
        row.components?.some((c) => c.customId === 'donation_open_form' || c.customId === 'donation_terms')
      );

      // Tahap 1: User klik tombol hijau "Konfirmasi" pada pesan welcome setelah isi formulir
      if (isWelcomeMessage) {
        const cachedForm = submittedDonationForms.get(String(interaction.channelId));
        let summaryMsg = null;

        if (cachedForm?.summaryMessageId) {
          summaryMsg = await interaction.channel?.messages?.fetch(cachedForm.summaryMessageId).catch(() => null);
        }

        if (!summaryMsg) {
          const recentMessages = await interaction.channel?.messages?.fetch({ limit: 20 }).catch(() => null);
          summaryMsg = recentMessages?.find((m) =>
            m.embeds?.[0]?.description?.includes('**Pembeli**') &&
            m.embeds?.[0]?.description?.includes('**Paket / Nominal**')
          );
        }

        if (!summaryMsg && !cachedForm) {
          await interaction.reply({
            content: 'Silakan isi **Fill Donation Form** terlebih dahulu sebelum menekan **Konfirmasi**.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const oldSummaryEmbed = summaryMsg?.embeds?.[0];
        const ign = cachedForm?.ign || extractFieldValue(oldSummaryEmbed, 'In-Game Name / ID');
        const packageAmount = cachedForm?.packageAmount || extractFieldValue(oldSummaryEmbed, 'Package / Total');
        const notes = cachedForm?.notes || extractFieldValue(oldSummaryEmbed, 'Notes');

        const choosePaymentEmbed = applyServerBranding(createEmbed({
          title: '💳 Pilih Metode Pembayaran',
          description: [
            `Halo ${interaction.user}, pesanan kamu telah dikonfirmasi!`,
            '',
            `**In-Game Name / ID:** \`${ign}\``,
            `**Paket / Nominal:** \`${packageAmount}\``,
            `**Catatan:** ${notes}`,
            '',
            'Silakan pilih metode pembayaran yang tersedia di bawah ini untuk melanjutkan ke proses invoice:',
            '• **QRIS** — Pembayaran instan & verifikasi otomatis',
            '• **PayPal** — Pembayaran internasional',
          ].join('\n'),
          color: '#57F287',
        }), interaction.guild, '#57F287');

        await interaction.deferUpdate().catch(() => {});
        const welcomeMessageId = interaction.message.id;
        await interaction.message.delete().catch(() => {});

        if (summaryMsg) {
          await summaryMsg.edit({
            embeds: [choosePaymentEmbed],
            components: [buildPaymentSelectionRow(welcomeMessageId)],
          }).catch(() => {});
        } else {
          const sentMsg = await interaction.channel.send({
            embeds: [choosePaymentEmbed],
            components: [buildPaymentSelectionRow(welcomeMessageId)],
          }).catch(() => null);
          submittedDonationForms.set(String(interaction.channelId), {
            ign,
            packageAmount,
            notes,
            summaryMessageId: sentMsg?.id || null,
          });
        }
        return;
      }

      // Tahap 2: User klik "Confirm Donation" pada embed invoice pembayaran (khusus PayPal)
      const oldEmbed = clickedEmbed;
      const paymentField = oldEmbed?.fields?.find(
        (f) => f.name === 'Metode pembayaran' || f.name === 'Payment Method'
      );

      if (!paymentField || paymentField.value === 'Not selected yet') {
        await interaction.reply({
          content: 'Please select **QRIS** or **PayPal** first before pressing **Confirm Donation**.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (paymentField.value.toUpperCase().includes('QRIS')) {
        await interaction.reply({
          content: 'Pembayaran QRIS diverifikasi otomatis. Silakan klik **Cek Pembayaran** setelah melakukan scan & transfer.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      clearInvoiceExpiryTimer(interaction.channelId);

      const ticketData = await getDonationTicketData(interaction.guildId, interaction.channelId).catch(() => null);
      if (ticketData) {
        ticketData.payment = {
          ...(ticketData.payment || {}),
          status: 'confirmed',
          confirmedAt: new Date().toISOString(),
        };
        await saveDonationTicketData(interaction.guildId, interaction.channelId, ticketData).catch(() => {});
      }

      await setChannelStatusLight(interaction.channel, 'paid');

      if (oldEmbed) {
        const updatedFields = oldEmbed.fields.map((f) =>
          f.name === 'Pembayaran'
            ? { name: 'Pembayaran', value: `${paymentField.value} - CONFIRMED (Waiting for Staff Processing)`, inline: false }
            : f
        );

        const confirmedEmbed = applyServerBranding(createEmbed({
          title: 'Konfirmasi pembayaran dikirim',
          description: `${oldEmbed.description || `Hello ${interaction.user}`}\n\nPembayaran dikonfirmasi. Staf silakan klik **Staff: PROSES** untuk memproses lalu **Staff: SELESAI** setelah donasi dikirim.`,
          color: '#57F287',
          fields: updatedFields,
        }), interaction.guild, '#57F287');

        await interaction.update({
          embeds: [confirmedEmbed],
          components: [buildStaffProcessRow({ claimed: false, completed: false })],
        }).catch(() => {});
      } else {
        await interaction.deferUpdate().catch(() => {});
      }

      const staffMention = config.donationStaffRoleId ? `<@&${config.donationStaffRoleId}> ` : '';
      await interaction.channel.send({
        content: `${staffMention}${interaction.user} telah mengonfirmasi pembayaran (${paymentField.value}). Silakan tunggu staff untuk mulai memproses donasi.`,
        allowedMentions: config.donationStaffRoleId
          ? { roles: [config.donationStaffRoleId], users: [interaction.user.id] }
          : { users: [interaction.user.id] },
      }).catch(() => {});
    } catch (error) {
      logger.error('Error confirming donation order:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Failed to confirm donation.' });
      }
    }
  },
};

const closeDonationHandler = {
  name: 'donation_close',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'close this donation ticket', { allowTicketCreator: true }, 4000);
      clearInvoiceExpiryTimer(interaction.channelId);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      await deleteDonationTicket(interaction.channel, interaction.member).catch(() => {});
      const deletedEmbed = applyServerBranding(
        successEmbed('Donation Ticket Deleted', 'This donation ticket will be deleted shortly.'),
        interaction.guild,
        '#57F287'
      );
      await safeSendInteractionReply(interaction, { embeds: [deletedEmbed] });
    } catch (error) {
      logger.error('Error deleting donation ticket on close button:', error);
      if (!interaction.replied && !interaction.deferred) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Failed to delete the donation ticket.' });
      }
    }
  },
};

const closeDonationModalHandler = {
  name: 'donation_close_modal',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'close this donation ticket', { allowTicketCreator: true }, 4000);
      clearInvoiceExpiryTimer(interaction.channelId);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      await deleteDonationTicket(interaction.channel, interaction.member).catch(() => {});
      const deletedEmbed = applyServerBranding(
        successEmbed('Donation Ticket Deleted', 'This donation ticket will be deleted shortly.'),
        interaction.guild,
        '#57F287'
      );
      await safeSendInteractionReply(interaction, { embeds: [deletedEmbed] });
    } catch (error) {
      logger.error('Error submitting close donation modal:', error);
    }
  },
};

const claimDonationHandler = {
  name: 'donation_claim',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'claim donation tickets', {}, 4000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      await claimDonationTicket(interaction.channel, interaction.user).catch(() => {});
      const claimedEmbed = applyServerBranding(
        successEmbed('Donation Ticket Claimed', 'You have claimed this donation ticket.'),
        interaction.guild,
        '#57F287'
      );
      await safeSendInteractionReply(interaction, { embeds: [claimedEmbed] });
    } catch (error) {
      logger.error('Error claiming donation ticket:', error);
    }
  },
};

const pinDonationHandler = {
  name: 'donation_pin',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'pin donation tickets', {}, 4000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      const channel = interaction.channel;
      if (!channel.parent) {
        await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'This donation ticket is not in a category.' });
        return;
      }

      const hasPinEmoji = channel.name.startsWith('📌');
      if (hasPinEmoji) {
        const newName = channel.name.replace(/^📌\s*/, '');
        await channel.edit({ name: newName, position: 999 }).catch(() => {});
        const unpinnedEmbed = applyServerBranding(createEmbed({
          title: 'Donation Ticket Unpinned',
          description: 'This donation ticket has been unpinned.',
          color: '#57F287',
        }), interaction.guild, '#57F287');
        await safeSendInteractionReply(interaction, {
          embeds: [unpinnedEmbed],
        });
      } else {
        const pinnedName = `📌 ${channel.name}`;
        await channel.edit({ name: pinnedName, position: 0 }).catch(() => {});
        const pinnedEmbed = applyServerBranding(createEmbed({
          title: 'Donation Ticket Pinned',
          description: 'This donation ticket has been pinned to the top of the category.',
          color: '#57F287',
        }), interaction.guild, '#57F287');
        await safeSendInteractionReply(interaction, {
          embeds: [pinnedEmbed],
        });
      }

      await logDonationEvent({
        client: interaction.client,
        guildId: interaction.guildId,
        event: {
          type: hasPinEmoji ? 'unpin' : 'pin',
          ticketId: channel.id,
          ticketNumber: channel.name.replace(/[^0-9]/g, ''),
          userId: interaction.user.id,
          executorId: interaction.user.id,
          metadata: { isPinned: !hasPinEmoji },
        },
      }).catch(() => {});
    } catch (error) {
      logger.error('Error pinning/unpinning donation ticket:', error);
    }
  },
};

const unclaimDonationHandler = {
  name: 'donation_unclaim',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'unclaim donation tickets', {}, 4000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      await unclaimDonationTicket(interaction.channel, interaction.member).catch(() => {});
      const unclaimedEmbed = applyServerBranding(
        successEmbed('Donation Ticket Unclaimed', 'This donation ticket has been unclaimed.'),
        interaction.guild,
        '#57F287'
      );
      await safeSendInteractionReply(interaction, { embeds: [unclaimedEmbed] });
    } catch (error) {
      logger.error('Error unclaiming donation ticket:', error);
    }
  },
};

const reopenDonationHandler = {
  name: 'donation_reopen',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'reopen donation tickets', {}, 4000);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      const { openCategoryMoveFailed } = await reopenDonationTicket(interaction.channel, interaction.member).catch(() => ({ openCategoryMoveFailed: false }));
      let reopenMessage = 'This donation ticket has been reopened.';
      if (openCategoryMoveFailed) {
        reopenMessage += ' Note: Could not move the channel back to the open donations category.';
      }
      const reopenedEmbed = applyServerBranding(
        successEmbed('Donation Ticket Reopened', reopenMessage),
        interaction.guild,
        '#57F287'
      );
      await safeSendInteractionReply(interaction, { embeds: [reopenedEmbed] });
    } catch (error) {
      logger.error('Error reopening donation ticket:', error);
    }
  },
};

const deleteDonationHandler = {
  name: 'donation_delete',
  async execute(interaction, client) {
    try {
      if (!(await ensureGuildContext(interaction))) return;
      await assertDonationPermission(interaction, client, 'delete donation tickets', {}, 4000);
      clearInvoiceExpiryTimer(interaction.channelId);

      const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      if (!deferSuccess) return;

      await deleteDonationTicket(interaction.channel, interaction.member).catch(() => {});
      const deletedEmbed = applyServerBranding(
        successEmbed('Donation Ticket Deleted', 'This donation ticket will be deleted shortly.'),
        interaction.guild,
        '#57F287'
      );
      await safeSendInteractionReply(interaction, { embeds: [deletedEmbed] });
    } catch (error) {
      logger.error('Error deleting donation ticket:', error);
    }
  },
};

export default createDonationHandler;
export {
  donationTermsHandler,
  donationTermsAgreeHandler,
  openDonationFormHandler,
  donationFormModalHandler,
  donationSelectPaymentHandler,
  donationCheckPaymentHandler,
  donationOrderClaimHandler,
  donationOrderCompleteHandler,
  donationViewTranscriptHandler,
  donationCancelInvoiceHandler,
  donationConfirmOrderHandler,
  closeDonationModalHandler,
  closeDonationHandler,
  claimDonationHandler,
  pinDonationHandler,
  unclaimDonationHandler,
  reopenDonationHandler,
  deleteDonationHandler,
};
