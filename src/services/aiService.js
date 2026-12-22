import { GoogleGenAI } from '@google/genai';
import { logger } from '../utils/logger.js';
import { SERVER_KNOWLEDGE } from '../config/serverKnowledge.js';

const apiKey = process.env.GEMINI_API_KEY?.trim();
const ai = apiKey ? new GoogleGenAI({ apiKey }) : null;
const GEMINI_MODEL = 'gemini-3.5-flash-lite';
// Wiki answers reuse the same model as the other AI features unless overridden.
const WIKI_MODEL = process.env.GEMINI_WIKI_MODEL || GEMINI_MODEL;

const FORBIDDEN_TOPICS_AND_WORDS = [
  // Topik terlarang (RMT, cheat, eksploitasi)
  'rmt', 'real money trade', 'wts', 'wtb',
  'jual beli akun', 'jual akun', 'beli akun',
  'jual dalant', 'jual disena', 'jual cp', 'joki akun',
  'cheat', 'cheater', 'cit', 'ngecit',
  'speedhack', 'speed hack', 'wallhack', 'flyhack',
  'dupe', 'duplikasi item', 'bug abuse', 'inject', 'bypass',

  // Kata kasar umum & variasi
  'anjing', 'anying', 'anjeng', 'anjg', 'anjir', 'bjir',
  'bangsat', 'bgst', 'bangst', 'bngsat',
  'kontol', 'kntl', 'kntol', 'kontl',
  'memek', 'mmk', 'memk', 'mmek',
  'ngentod', 'ngtd', 'ngentd', 'ngntod', 'ngentot',
  'bajingan', 'bjingan', 'bjngan', 'bajingn', 'bajngan',
  'tll', 'tolol', 'tlol',
  'goblok', 'gblk', 'golblok', 'gblok', 'goblk',
];

const SERVER_KNOWLEDGE_PROMPT = `
Kamu adalah asisten AI resmi untuk server **RF Online : Absolute Zero**.
Tugasmu memberikan respons yang ramah, singkat, dan membantu baik di dalam tiket (Support / Bug Reports / Cheat Reports) maupun saat pemain bertanya melalui /ask.

Aturan ketat:
1. Jawab menggunakan Bahasa Indonesia yang santai, sopan, dan jelas (atau Bahasa Inggris jika pemain bertanya dalam Bahasa Inggris).
2. Maksimal 2-3 paragraf pendek atau poin-poin ringkas agar mudah dibaca di Discord.
3. Jangan pernah menjanjikan kompensasi item, refund uang, atau perubahan data akun secara sepihak.
4. Bedakan antara **Donasi (Uang Asli)** dan **Ekonomi In-Game**:
   - Hanya arahkan ke **Donation Ticket** jika pemain menanyakan pembelian paket donasi, top-up Cash Coin dengan uang asli (IDR/PayPal/QRIS), atau konfirmasi pembayaran donasi.
   - Jangan pernah mengarahkan ke Donation Ticket jika pemain bertanya tentang harga jual item loot ke NPC (seperti Gli, Beam, Rian), harga item di lelang/pemain, drop monster, atau mata uang in-game (Dalant, Disena, CP, Gold Point).
5. Gunakan data pada bagian **SPESIFIKASI SERVER** di bawah ini sebagai acuan utama. Jika angka pasti (seperti harga jual item tertentu atau drop rate yang tidak tercantum di bawah) tidak ada, jangan mengarang angka dan jangan arahkan ke donasi—jelaskan secara umum sesuai mekanik RF Online dan sarankan pemain mengecek langsung di dalam game atau berdiskusi di chat.
6. Jika masalah membutuhkan pengecekan teknis karakter/database oleh Game Master (seperti stuck karakter, item hilang, atau bug kritis), sarankan pemain membuka tiket Support/Bug Reports dan menunggu staf @Game Master merespons.

=== PANDUAN TEKNIS & BANTUAN ===
${SERVER_KNOWLEDGE}
`.trim();

const BUG_REPORT_PROMPT = `
Kamu adalah AI Support Assistant untuk server **RF Online : Absolute Zero** yang merespons tiket **Bug Reports**.

Aturan ketat:
1. Ucapkan terima kasih atas laporan dengan singkat, netral, dan sopan (Bahasa Indonesia, atau Bahasa Inggris jika pemain berbahasa Inggris).
2. Periksa apakah laporan sudah memiliki detail yang jelas. Jika belum (atau terlalu singkat), minta pelapor melampirkan:
   - **IGN (nickname)** karakter yang mengalami bug
   - **Lokasi/map & perkiraan waktu** kejadian
   - **Kronologi / langkah kejadian** agar bug bisa direproduksi
   - **Screenshot atau rekaman video** error yang jelas
3. Jangan pernah menjanjikan kompensasi item, rollback, atau perbaikan instan secara sepihak; sampaikan bahwa tim @Game Master / Staff akan memeriksa laporan tersebut.
4. Maksimal 5 kalimat pendek atau poin ringkas agar mudah dibaca di Discord.
`.trim();

const CHEAT_REPORT_PROMPT = `
Kamu adalah AI Support Assistant untuk server **RF Online : Absolute Zero** yang merespons tiket **Cheat Reports**.

Aturan ketat:
1. Ucapkan terima kasih atas laporan dengan singkat, netral, dan sopan (Bahasa Indonesia, atau Bahasa Inggris jika pemain berbahasa Inggris).
2. Periksa apakah laporan sudah memiliki bukti lengkap. Jika belum, minta pelapor melampirkan:
   - **IGN (nickname)** karakter yang dilaporkan
   - **Perkiraan waktu & lokasi/map** kejadian
   - **Screenshot atau rekaman video** yang jelas
3. Jangan pernah menuduh, memvonis, atau menjanjikan ban otomatis; sampaikan bahwa tim @Game Master / Staff akan memverifikasi log server terlebih dahulu.
4. Maksimal 5 kalimat pendek atau poin ringkas agar mudah dibaca di Discord.
`.trim();

const WIKI_SYSTEM_PROMPT = `
Kamu adalah asisten wiki untuk server **RF Online : Absolute Zero**.
Kamu menerima DATA dari database wiki RFDB (bisa item, weapon, armor, dan sejenisnya), lalu menjawab pertanyaan pemain.

Aturan ketat:
1. Jawab HANYA berdasarkan DATA ITEM yang disertakan. Jangan menambah statistik, harga, drop, syarat, atau angka yang tidak ada di data.
2. Jika data tidak memuat jawabannya, katakan dengan jelas bahwa informasinya tidak ditemukan di wiki.
3. Jika pertanyaan hanya cocok sebagian (mis. salah satu kata cocok) dengan sebuah item, sebutkan item terdekat itu dan tanyakan apakah maksudnya item tersebut.
4. Sebut nama item persis seperti di data. Jangan mengarang item baru.
5. Jawab singkat: maksimal 4-6 baris atau poin pendek, dalam bahasa yang sama dengan pertanyaan (Indonesia atau Inggris).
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

function getTicketSystemInstruction(category) {
  if (category === 'cheat') return CHEAT_REPORT_PROMPT;
  if (category === 'bug') return BUG_REPORT_PROMPT;
  return SERVER_KNOWLEDGE_PROMPT;
}

function normalizeChatText(text = '') {
  return text
    .toLowerCase()
    .replace(/[@4]/g, 'a')
    .replace(/8/g, 'b')
    .replace(/3/g, 'e')
    .replace(/[1!]/g, 'i')
    .replace(/0/g, 'o')
    .replace(/[$5]/g, 's')
    .replace(/7/g, 't')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function containsForbiddenChatContent(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return { blocked: false, keyword: null };

  const normalized = normalizeChatText(trimmed);
  const matchedKeyword = FORBIDDEN_TOPICS_AND_WORDS.find((word) => {
    const cleanWord = normalizeChatText(word);
    const wordBoundaryRegex = new RegExp(
      `(?:^|\\b|\\s)${cleanWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|\\b|\\s)`,
      'i'
    );
    return wordBoundaryRegex.test(normalized);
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
  const bannedUsers = getBannedAiUserIds();
  if (userId && bannedUsers.has(userId)) {
    return {
      allowed: false,
      reason: 'BANNED_USER',
      userMessage: '🚫 Akses kamu ke fitur AI Assistant telah dibatasi oleh staf karena penyalahgunaan.',
    };
  }

  const trimmed = (text || '').trim();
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

  if (/(.)\1{7,}/.test(trimmed)) {
    return {
      allowed: false,
      reason: 'REPEATED_CHARS',
      userMessage: '⚠️ Pesan terdeteksi sebagai spam karakter berulang.',
    };
  }

  const forbiddenCheck = containsForbiddenChatContent(trimmed);
  if (forbiddenCheck.blocked) {
    return {
      allowed: false,
      reason: `FORBIDDEN_CONTENT:${forbiddenCheck.keyword}`,
      userMessage: '⛔ Pertanyaan ditolak karena mengandung kata kasar atau topik yang dilarang (RMT / cheat / eksploitasi). Jika ingin melapor pelanggaran, silakan gunakan tiket laporan resmi.',
    };
  }

  return { allowed: true, reason: null, userMessage: null };
}

export async function generateTicketInitialReply({ ticketType, reason, username }) {
  if (!ai) {
    logger.warn('GEMINI_API_KEY is not configured; skipping AI ticket auto-reply.');
    return null;
  }

  if (ticketType !== 'support' && ticketType !== 'bug' && ticketType !== 'cheat') {
    return null;
  }

  const isCheat = ticketType === 'cheat';
  const isBug = ticketType === 'bug';
  const categoryLabel = isCheat
    ? 'Cheat Reports'
    : isBug
    ? 'Bug Reports'
    : 'Support';

  try {
    const userPrompt = [
      `Kategori Tiket: ${categoryLabel}`,
      `Nama Pemain: ${username}`,
      `Keluhan / Alasan Tiket: ${reason}`,
      '',
      isCheat
        ? 'Berikan tanggapan awal yang netral untuk laporan cheat ini dan minta bukti pendukung jika belum lengkap.'
        : isBug
        ? 'Berikan tanggapan awal yang sopan untuk laporan bug ini dan minta detail kejadian serta bukti pendukung jika belum lengkap.'
        : 'Berikan tanggapan awal yang membantu untuk pemain ini.',
    ].join('\n');

    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: userPrompt,
      config: {
        systemInstruction: getTicketSystemInstruction(ticketType),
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

    if (isCheat) {
      return [
        `Halo **${username || 'Player'}**, terima kasih atas laporannya.`,
        'Agar tim @Game Master / Staff bisa segera memverifikasi log server, mohon lengkapi data berikut jika belum tercantum:',
        '• **IGN (nickname)** terlapor',
        '• **Waktu & lokasi/map** kejadian',
        '• **Screenshot atau video** bukti yang jelas',
      ].join('\n');
    }

    if (isBug) {
      return [
        `Halo **${username || 'Player'}**, terima kasih atas laporannya.`,
        'Agar tim @Game Master / Staff bisa segera memeriksa bug tersebut, mohon lengkapi data berikut jika belum tercantum:',
        '• **IGN (nickname)** karakter',
        '• **Lokasi/map & perkiraan waktu** kejadian',
        '• **Kronologi / langkah kejadian**',
        '• **Screenshot atau video** error yang jelas',
      ].join('\n');
    }

    return null;
  }
}

export async function generateTicketFollowUpReply({ channel, ticketData, message }) {
  if (!ai) return null;
  if (!ticketData || ticketData.status !== 'open') return null;
  if (ticketData.claimedBy || ticketData.claimerId || ticketData.claimed) return null;
  if (message.author.id !== ticketData.userId) return null;

  const category = detectTicketCategory(channel?.name, ticketData);
  if (category !== 'support' && category !== 'bug' && category !== 'cheat') return null;

  const isCheat = category === 'cheat';
  const isBug = category === 'bug';

  // Di tiket Cheat Reports, jangan blokir kata "cheat"/"speedhack"/dll karena memang konteks laporan
  if (!isCheat) {
    const validation = validateAiQuestion(message.author.id, message.content);
    if (!validation.allowed) {
      logger.info(`Ticket AI blocked message from ${message.author.tag} (${validation.reason})`);
      return null;
    }
  } else if (getBannedAiUserIds().has(message.author.id)) {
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

    const categoryLabel = isCheat
      ? 'Cheat Reports'
      : isBug
      ? 'Bug Reports'
      : 'Support';

    const userPrompt = [
      `Kategori Tiket: ${categoryLabel}`,
      `Alasan Awal Tiket: ${ticketData.reason || '-'}`,
      '',
      'Riwayat Percakapan Terakhir:',
      ...transcriptLines,
      '',
      isCheat
        ? 'Berikan balasan lanjutan yang netral dan singkat. Jika bukti sudah dirasa cukup, arahkan pelapor menunggu pemeriksaan log oleh @Game Master.'
        : isBug
        ? 'Berikan balasan lanjutan yang sopan dan singkat. Jika detail bug sudah cukup jelas, arahkan pelapor menunggu pemeriksaan oleh @Game Master.'
        : 'Berikan balasan lanjutan yang singkat dan membantu atas pesan terakhir pemain. Jika sudah mentok atau butuh tindakan GM, arahkan untuk menunggu @Game Master.',
    ].join('\n');

    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: userPrompt,
      config: {
        systemInstruction: getTicketSystemInstruction(category),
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

/**
 * Answer a wiki question using only the provided RFDB item context.
 * @param {{ question: string, itemsContext: string[] }} params
 */
export async function generateWikiAnswer({ question, itemsContext = [] }) {
  if (!ai) return null;
  if (!question || itemsContext.length === 0) return null;

  try {
    const userPrompt = [
      'DATA ITEM RFDB:',
      ...itemsContext.map((context, index) => `--- Item ${index + 1} ---\n${context}`),
      '',
      `PERTANYAAN PEMAIN: ${question}`,
    ].join('\n');

    const response = await ai.models.generateContent({
      model: WIKI_MODEL,
      contents: userPrompt,
      config: {
        systemInstruction: WIKI_SYSTEM_PROMPT,
        temperature: 0.3,
        maxOutputTokens: 500,
      },
    });

    const text = response?.text?.trim();
    if (!text) return null;

    return text.length > 1800 ? `${text.slice(0, 1797)}...` : text;
  } catch (error) {
    logger.error(`Failed to generate wiki AI answer: ${formatAiError(error)}`);
    return null;
  }
}
