import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { AttachmentBuilder } from 'discord.js';

const DEFAULT_WELCOME_DIR = path.resolve(
  process.env.WELCOME_ASSETS_DIR || './assets/welcome'
);

const MIME_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const ALLOWED_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);

function detectExtension(url, contentType = '') {
  const cleanMime = contentType.split(';')[0].trim().toLowerCase();
  if (MIME_TO_EXT[cleanMime]) {
    return MIME_TO_EXT[cleanMime];
  }

  try {
    const pathname = new URL(url).pathname.toLowerCase();
    const ext = path.extname(pathname).replace('.', '');
    if (ALLOWED_EXTS.has(ext)) {
      return ext === 'jpeg' ? 'jpg' : ext;
    }
  } catch {
    // Abaikan jika URL tidak valid untuk diparse
  }

  return 'png';
}

function isAllowedSourceUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export async function removeGuildWelcomeImages(guildId, baseDir = DEFAULT_WELCOME_DIR) {
  await fs.mkdir(baseDir, { recursive: true });
  const entries = await fs.readdir(baseDir);
  const prefix = `${guildId}.`;

  await Promise.all(
    entries
      .filter((name) => name.startsWith(prefix))
      .map((name) => fs.rm(path.join(baseDir, name), { force: true }))
  );
}

export async function saveWelcomeImageFromSource({
  guildId,
  uploadedFile,
  imageUrl,
  baseDir = DEFAULT_WELCOME_DIR,
}) {
  const sourceUrl = uploadedFile?.url?.trim() || imageUrl?.trim();
  if (!sourceUrl) {
    return null;
  }

  if (!isAllowedSourceUrl(sourceUrl)) {
    throw new Error('URL gambar tidak valid. Gunakan http/https atau upload file.');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);

  let response;
  try {
    response = await fetch(sourceUrl, { signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }

  if (!response.ok) {
    throw new Error(`Gagal mengunduh gambar (HTTP ${response.status}).`);
  }

  const contentType = response.headers.get('content-type') || '';
  const buffer = Buffer.from(await response.arrayBuffer());

  if (buffer.length === 0) {
    throw new Error('File gambar kosong.');
  }

  const ext = detectExtension(sourceUrl, contentType);
  const fileName = `${guildId}.${ext}`;
  const filePath = path.join(baseDir, fileName);

  await removeGuildWelcomeImages(guildId, baseDir);
  await fs.writeFile(filePath, buffer);

  return {
    fileName,
    filePath,
    relativePath: path.relative(process.cwd(), filePath).replaceAll('\\', '/'),
    size: buffer.length,
  };
}

export function resolveStoredWelcomeImage(guildId, storedPath, baseDir = DEFAULT_WELCOME_DIR) {
  if (storedPath) {
    const candidate = path.isAbsolute(storedPath)
      ? storedPath
      : path.resolve(process.cwd(), storedPath);

    if (fsSync.existsSync(candidate)) {
      return {
        filePath: candidate,
        fileName: path.basename(candidate),
      };
    }
  }

  if (!fsSync.existsSync(baseDir)) {
    return null;
  }

  const match = fsSync
    .readdirSync(baseDir)
    .find((name) => name.startsWith(`${guildId}.`));

  if (!match) {
    return null;
  }

  return {
    filePath: path.join(baseDir, match),
    fileName: match,
  };
}

export function buildWelcomeImageAttachment({
  guildId,
  storedPath,
  fallbackPath = null,
}) {
  const resolved =
    resolveStoredWelcomeImage(guildId, storedPath) ||
    (fallbackPath && fsSync.existsSync(fallbackPath)
      ? { filePath: fallbackPath, fileName: path.basename(fallbackPath) }
      : null);

  if (!resolved) {
    return null;
  }

  return {
    fileName: resolved.fileName,
    attachment: new AttachmentBuilder(resolved.filePath, { name: resolved.fileName }),
  };
}
