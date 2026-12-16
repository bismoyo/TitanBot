import { GoogleGenAI } from '@google/genai';
import { logger } from '../utils/logger.js';

const apiKey = process.env.GEMINI_API_KEY?.trim();
const ai = apiKey ? new GoogleGenAI({ apiKey }) : null;
const GEMINI_MODEL = 'gemini-3.5-flash-lite';

const SERVER_KNOWLEDGE_PROMPT = `
Kamu adalah asisten AI resmi untuk server **RF Online : Absolute Zero**.
Tugasmu memberikan respons yang ramah, singkat, dan membantu baik di dalam tiket (Support / Bug Reports) maupun saat pemain bertanya di channel komunitas.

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

export function getConfiguredAiChannelIds() {
  const raw = process.env.AI_CHAT_CHANNEL_IDS || '';
  return new Set(
    raw
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
  );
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

export async function generateChannelChatReply({ message, cleanQuestion, isDedicatedAiChannel = false }) {
  if (!ai) return null;
  if (!cleanQuestion || cleanQuestion.trim().length === 0) return null;

  try {
    let referencedContext = '';
    if (message.reference?.messageId) {
      const refMsg = await message.channel.messages.fetch(message.reference.messageId).catch(() => null);
      if (refMsg) {
        const refText = refMsg.content || refMsg.embeds?.[0]?.description || '';
        if (refText) {
          referencedContext = `Pesan yang di-reply (${refMsg.author?.username || 'User'}): ${refText.slice(0, 400)}`;
        }
      }
    }

    const modeLabel = isDedicatedAiChannel
      ? 'Channel Tanya-Jawab / FAQ Khusus'
      : 'Global Chat (Mention / Reply ke Bot)';

    const userPrompt = [
      `Lokasi: #${message.channel.name} (${modeLabel})`,
      `Pemain: ${message.author.username}`,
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
    logger.error(`Failed to generate Gemini AI channel chat reply (${message.channel?.id}): ${formatAiError(error)}`);
    return null;
  }
}
