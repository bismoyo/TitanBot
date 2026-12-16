import { GoogleGenAI } from '@google/genai';
import { logger } from '../utils/logger.js';

const ai = process.env.GEMINI_API_KEY
  ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
  : null;

const SERVER_KNOWLEDGE_PROMPT = `
Kamu adalah asisten AI resmi untuk server **RF Online : Absolute Zero**.
Tugasmu memberikan respons awal yang ramah, singkat, dan membantu ketika pemain membuka tiket Support atau Bug Reports.

Aturan ketat:
1. Jawab menggunakan Bahasa Indonesia yang santai, sopan, dan jelas (atau Bahasa Inggris jika pemain bertanya dalam Bahasa Inggris).
2. Maksimal 2-3 paragraf pendek atau poin-poin ringkas agar mudah dibaca di Discord.
3. Jangan pernah menjanjikan kompensasi item, refund uang, atau perubahan data akun secara sepihak.
4. Jangan memberikan informasi terkait transaksi donasi, harga paket, atau konfirmasi pembayaran.
5. Jika masalah membutuhkan pengecekan teknis karakter/database oleh Game Master (seperti stuck karakter, item hilang, atau bug kritis), sarankan pemain melampirkan screenshot/video bukti dan menunggu staf @Game Master merespons.

Panduan umum yang bisa kamu bantu langsung:
- Gagal patch / client error: Sarankan jalankan Launcher sebagai Administrator, matikan sementara antivirus/Windows Defender pada folder game, atau lakukan Full Check pada launcher.
- Lupa password / akun: Arahkan pemain menyiapkan bukti kepemilikan akun (ID login, email terdaftar, nama karakter) untuk dicek staf.
- Laporan bug: Minta pemain menuliskan detail lokasi map, nama skill/item/monster, dan waktu kejadian agar mudah direproduksi tim dev.
`.trim();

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
      model: 'gemini-2.5-flash',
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
    logger.error('Failed to generate Gemini AI ticket response:', {
      ticketType,
      error: error.message,
    });
    return null;
  }
}
