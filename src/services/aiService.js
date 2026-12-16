import { GoogleGenAI } from '@google/genai';
import { logger } from '../utils/logger.js';

const apiKey = process.env.GEMINI_API_KEY?.trim();
const ai = apiKey ? new GoogleGenAI({ apiKey }) : null;
const GEMINI_MODEL = 'gemini-3.5-flash-lite';

const FORBIDDEN_TOPICS_AND_WORDS = [
  // Topik terlarang (RMT, cheat, eksploitasi)
  'rmt',
  'real money trade',
  'wts',
  'wtb',
  'jual beli akun',
  'jual akun',
  'beli akun',
  'jual dalant',
  'jual disena',
  'jual cp',
  'joki akun',
  'cheat',
  'cheater',
  'cit',
  'ngecit',
  'speedhack',
  'speed hack',
  'wallhack',
  'flyhack',
  'dupe',
  'duplikasi item',
  'bug abuse',
  'inject',
  'bypass',
  // Kata kasar umum & variasi
  'anjing',
  'anying',
  'anjeng',
  'anjg',
  'anjir',
  'bjir',
  'bangsat',
  'bgst',
  'bangst',
  'bngsat',
  'kontol',
  'kntl',
  'kntol',
  'kontl',
  'memek',
  'mmk',
  'memk',
  'mmek',
  'ngentod',
  'ngtd',
  'ngentd',
  'ngntod',
  'ngentot',
  'bajingan',
  'bjingan',
  'bjngan',
  'bajingn',
  'bajngan',
  'tll',
  'tolol',
  'tlol',
  'goblok',
  'gblk',
  'golblok',
  'gblok',
  'goblk',
];

const SERVER_KNOWLEDGE_PROMPT = `
Kamu adalah asisten AI resmi untuk server **RF Online : Absolute Zero**.
Tugasmu memberikan respons yang ramah, singkat, dan membantu baik di dalam tiket (Support / Bug Reports) maupun saat pemain bertanya melalui /ask.

Aturan ketat:
1. Jawab menggunakan Bahasa Indonesia yang santai, sopan, dan jelas (atau Bahasa Inggris jika pemain bertanya dalam Bahasa Inggris).
2. Maksimal 2-3 paragraf pendek atau poin-poin ringkas agar mudah dibaca di Discord.
3. Jangan pernah menjanjikan kompensasi item, refund uang, atau perubahan data akun secara sepihak.
4. Bedakan antara **Donasi (Uang Asli)** dan **Ekonomi In-Game**:
   - Hanya arahkan ke **Donation Ticket** jika pemain menanyakan pembelian paket donasi, top-up Cash Coin dengan uang asli (IDR/PayPal/QRIS), atau konfirmasi pembayaran donasi.
   - Jangan pernah mengarahkan ke Donation Ticket jika pemain bertanya tentang harga jual item loot ke NPC (seperti Gli, Beam, Rian), harga item di lelang/pemain, drop monster, atau mata uang in-game (Dalant, Disena, CP, Gold Point).
5. Jika angka pasti (seperti harga jual spesifik item loot ke NPC atau drop rate tertentu) belum tercantum di panduan ini, jangan mengarang angka dan jangan arahkan ke donasi—jelaskan secara umum sesuai mekanik RF Online bahwa harga jual item loot (seperti Gli/Beam/Rian) bergantung pada rate server dan pajak ras, lalu sarankan pemain mengecek langsung ke NPC Merchant/Sundries di dalam game atau berdiskusi dengan pemain lain di chat.
6. Jika masalah membutuhkan pengecekan teknis karakter/database oleh Game Master (seperti stuck karakter, item hilang, atau bug kritis), sarankan pemain membuka tiket Support/Bug Reports dan menunggu staf @Game Master merespons.

Panduan umum yang bisa kamu bantu langsung:
- Farming & Loot In-Game: Item seperti Gli, Beam, dan Rian adalah item loot hasil hunting monster yang dijual ke NPC Merchant/Sundries untuk mendapatkan mata uang bangsa (Dalant/Disena/CP).
- Gagal patch / client error: Sarankan jalankan Launcher sebagai Administrator, matikan sementara antivirus/Windows Defender pada folder game, atau lakukan Full Check pada launcher.
- Lupa password / akun: Arahkan pemain membuka tiket Support dan menyiapkan bukti kepemilikan akun (ID login, email terdaftar, nama karakter) untuk dicek staf.
- Laporan bug: Minta pemain menuliskan detail lokasi map, nama skill/item/monster, dan waktu kejadian agar mudah direproduksi tim dev.
- Harga Jual Dasar Beam. Tercatat senilai 16.430 Dalant (dengan biaya simpan bank 126) pada pengaturan database standar.
- Harga Jual Dasar Gli. Tercatat senilai 13.690 Dalant (dengan biaya simpan bank 105) pada pengaturan database standar.
`.trim();

function formatAiError(error) {
  if (!error) return 'Unknown error';
  const status = error?.status ?? error?.statusCode ?? error?.code ?? error?.response?.status ?? 'n/a';
  const msg = error?.message || String(error);
  const details = error?.details ? ` | details=${JSON.stringify(error.details)}` : '';
  return `status=${status} | message=${msg}${details}`;
}

function detectTicketCategory(channelName = '', ticketData = {}) {
  const raw = `${ticketData?.category || ticketData?.type || ''} ${channelName}`.toLowerCase();
  if (raw.includes('donation')) return 'donation';
  if (raw.includes('cheat')) return 'cheat';
  if (raw.includes('bug')) return 'bug';
  return 'support';
}

function normalizeChatText(text = '') {
  return text
    .toLowerCase()
    .replace(/0/g, 'o')
    .replace(/1/g, 'i')
    .replace(/3/g, 'e')
    .replace(/4/g, 'a')
    .replace(/5/g, 's')
    .replace(/7/g, 't')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function containsForbiddenChatContent(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return { blocked: false, keyword: null };

  const normalized = normalizeChatText(trimmed);
  const compact = normalized.replace(/\s+/g, '');

  const matchedKeyword = FORBIDDEN_TOPICS_AND_WORDS.find((word) => {
    const cleanWord = normalizeChatText(word);
    const compactWord = cleanWord.replace(/\s+/g, '');
    const wordBoundaryRegex = new RegExp(
      `(?:^|\\b|\\s)${cleanWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|\\b|\\s)`,
      'i'
    );

    if (wordBoundaryRegex.test(normalized)) {
      return true;
    }

    // Tangkap variasi tanpa spasi / disisipi simbol untuk kata >= 4 huruf (misal: "t o l o l", "t0l0l", "tlol")
    if (compactWord.length >= 4 && compact.includes(compactWord)) {
      return true;
    }

    return false;
  });

  return {
    blocked: Boolean(matchedKeyword),
    keyword: matchedKeyword || null,
  };
}

export function getConfiguredAiChannelIds() {
  const raw = process.env.AI_CHAT_CHANNEL_IDS || '';
  return new Set(
    raw
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
  );
}

export function getBannedAiUserIds() {
  const raw = process.env.AI_BANNED_USER_IDS || '';
  return new Set(
    raw
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
  );
}

export function validateAiQuestion(userId, text) {
  // 1. Cek blacklist user dari AI_BANNED_USER_IDS
  const bannedUsers = getBannedAiUserIds();
  if (userId && bannedUsers.has(userId)) {
    return {
      allowed: false,
      reason: 'BANNED_USER',
      userMessage: '🚫 Akses kamu ke fitur AI Assistant telah dibatasi oleh staf karena penyalahgunaan.',
    };
  }

  const trimmed = (text || '').trim();

  // 2. Cek panjang pesan (anti spam terlalu pendek / terlalu panjang)
  if (trimmed.length < 3) {
    return {
      allowed: false,
      reason: 'TOO_SHORT',
      userMessage: '⚠️ Pertanyaan terlalu singkat (minimal 3 karakter).',
    };
  }

  if (trimmed.length > 600) {
    return {
      allowed: false,
      reason: 'TOO_LONG',
      userMessage: '⚠️ Pertanyaan terlalu panjang (maksimal 600 karakter). Silakan ringkas pertanyaanmu.',
    };
  }

  // 3. Cek spam karakter berulang (contoh: "aaaaaaaa" atau "????????")
  if (/(.)\1{7,}/.test(trimmed)) {
    return {
      allowed: false,
      reason: 'REPEATED_CHARS',
      userMessage: '⚠️ Pesan terdeteksi sebagai spam karakter berulang.',
    };
  }

  // 4. Cek kata kasar & topik terlarang (RMT / cheat / bug abuse)
  const forbiddenCheck = containsForbiddenChatContent(trimmed);
  if (forbiddenCheck.blocked) {
    return {
      allowed: false,
      reason: `FORBIDDEN_CONTENT:${forbiddenCheck.keyword}`,
      userMessage:
        '⛔ Pertanyaan ditolak karena mengandung kata kasar atau topik yang dilarang (RMT / cheat / eksploitasi). Jika ingin melapor pelanggaran, silakan gunakan tiket laporan resmi.',
    };
  }

  return { allowed: true, reason: null, userMessage: null };
}

export async function generateTicketInitialReply({ ticketType, reason, username }) {
  if (!ai) {
    logger.warn('GEMINI_API_KEY is not configured; skipping AI ticket auto-reply.');
    return null;
  }

  if (ticketType !== 'support' && ticketType !== 'bug') {
    return null;
  }

  try {
    const categoryLabel = ticketType === 'bug' ? 'Bug Reports' : 'Support';
    const userPrompt = [
      `Kategori Tiket: ${categoryLabel}`,
      `Nama Pemain: ${username}`,
      `Keluhan / Alasan Tiket: ${reason}`,
      '',
      'Berikan tanggapan awal yang membantu untuk pemain ini.',
    ].join('\n');

    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: userPrompt,
      config: {
        systemInstruction: SERVER_KNOWLEDGE_PROMPT,
        temperature: 0.4,
        maxOutputTokens: 450,
      },
    });

    const text = response?.text?.trim();
    if (!text) {
      logger.warn('Gemini AI returned empty response for ticket initial reply', { ticketType });
      return null;
    }

    return text.length > 1800 ? `${text.slice(0, 1797)}...` : text;
  } catch (error) {
    logger.error(`Failed to generate Gemini AI ticket response (${ticketType}): ${formatAiError(error)}`);
    return null;
  }
}

export async function generateTicketFollowUpReply({ channel, ticketData, message }) {
  if (!ai) return null;
  if (!ticketData || ticketData.status !== 'open') return null;

  if (ticketData.claimedBy || ticketData.claimerId || ticketData.claimed) return null;

  if (message.author.id !== ticketData.userId) return null;

  const category = detectTicketCategory(channel?.name, ticketData);
  if (category !== 'support' && category !== 'bug') return null;

  const validation = validateAiQuestion(message.author.id, message.content);
  if (!validation.allowed) {
    logger.info(`Ticket AI blocked message from ${message.author.tag} (${validation.reason})`);
    return null;
  }

  try {
    const fetched = await channel.messages.fetch({ limit: 15 }).catch(() => null);
    const history = fetched ? [...fetched.values()].reverse() : [];

    const aiReplyCount = history.filter(
      (m) => m.author?.id === channel.client.user?.id && m.embeds?.[0]?.title === '🤖 AI Support Assistant'
    ).length;
    if (aiReplyCount >= 4) return null;

    const transcriptLines = history
      .map((m) => {
        if (m.author?.bot && m.embeds?.[0]?.title === '🤖 AI Support Assistant') {
          return `AI Assistant: ${m.embeds[0].description || ''}`;
        }
        if (!m.author?.bot && m.content) {
          return `${m.author.username}: ${m.content}`;
        }
        return null;
      })
      .filter(Boolean)
      .slice(-8);

    const categoryLabel = category === 'bug' ? 'Bug Reports' : 'Support';
    const userPrompt = [
      `Kategori Tiket: ${categoryLabel}`,
      `Alasan Awal Tiket: ${ticketData.reason || '-'}`,
      '',
      'Riwayat Percakapan Terakhir:',
      ...transcriptLines,
      '',
      'Berikan balasan lanjutan yang singkat dan membantu atas pesan terakhir pemain. Jika sudah mentok atau butuh tindakan GM, arahkan untuk menunggu @Game Master.',
    ].join('\n');

    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: userPrompt,
      config: {
        systemInstruction: SERVER_KNOWLEDGE_PROMPT,
        temperature: 0.4,
        maxOutputTokens: 450,
      },
    });

    const text = response?.text?.trim();
    if (!text) return null;

    return text.length > 1800 ? `${text.slice(0, 1797)}...` : text;
  } catch (error) {
    logger.error(`Failed to generate Gemini AI ticket follow-up (${channel?.id}): ${formatAiError(error)}`);
    return null;
  }
}

export async function generateChannelChatReply({
  message = null,
  interaction = null,
  cleanQuestion,
  isDedicatedAiChannel = false,
}) {
  if (!ai) return null;
  if (!cleanQuestion || cleanQuestion.trim().length === 0) return null;

  try {
    let referencedContext = '';
    if (message?.reference?.messageId && message?.channel) {
      const refMsg = await message.channel.messages.fetch(message.reference.messageId).catch(() => null);
      if (refMsg) {
        const refText = refMsg.content || refMsg.embeds?.[0]?.description || '';
        if (refText) {
          referencedContext = `Pesan yang di-reply (${refMsg.author?.username || 'User'}): ${refText.slice(0, 400)}`;
        }
      }
    }

    const channelObj = message?.channel || interaction?.channel;
    const userObj = message?.author || interaction?.user;
    const channelName = channelObj?.name || 'channel';
    const username = userObj?.username || 'Pemain';

    const modeLabel = interaction
      ? 'Slash Command /ask (Ephemeral)'
      : isDedicatedAiChannel
        ? 'Channel Tanya-Jawab / FAQ Khusus'
        : 'Global Chat';

    const userPrompt = [
      `Lokasi: #${channelName} (${modeLabel})`,
      `Pemain: ${username}`,
      referencedContext || null,
      `Pertanyaan / Pesan Pemain: ${cleanQuestion}`,
      '',
      'Berikan jawaban yang singkat, ramah, dan langsung ke inti pertanyaan pemain.',
    ]
      .filter(Boolean)
      .join('\n');

    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: userPrompt,
      config: {
        systemInstruction: SERVER_KNOWLEDGE_PROMPT,
        temperature: 0.5,
        maxOutputTokens: 400,
      },
    });

    const text = response?.text?.trim();
    if (!text) return null;

    return text.length > 1800 ? `${text.slice(0, 1797)}...` : text;
  } catch (error) {
    const channelId = message?.channel?.id || interaction?.channel?.id || 'unknown';
    logger.error(`Failed to generate Gemini AI channel chat reply (${channelId}): ${formatAiError(error)}`);
    return null;
  }
}
