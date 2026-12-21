// Composes the welcome card: the server's welcome background with the member's
// Discord avatar centered on it as a round picture.
// Background: the guild's saved welcome image, else the branded default in
// assets/branding/welcome-default.jpg (committed to the repo so Railway has it
// after every deploy; assets/welcome/ is git-ignored and wiped on redeploy).
import fsSync from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const AVATAR_RATIO = 0.22; // avatar diameter as a share of the banner width
const RING_WIDTH = 4;
const DEFAULT_BACKGROUND = path.resolve('assets/branding/welcome-default.jpg');

export function defaultWelcomeBackground() {
  return fsSync.existsSync(DEFAULT_BACKGROUND) ? DEFAULT_BACKGROUND : null;
}

async function fetchAvatar(url) {
  if (!url) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    return buffer.length > 0 ? buffer : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

// dest-in keeps only the pixels inside the circle, turning the square avatar round.
function circleMask(size) {
  const half = size / 2;
  return Buffer.from(
    `<svg width="${size}" height="${size}" xmlns="http://www.w3.org/2000/svg">` +
      `<circle cx="${half}" cy="${half}" r="${half}" fill="#ffffff"/></svg>`,
  );
}

// A light ring around the avatar so it stands out from the dark banner.
function avatarRing(size) {
  const half = size / 2;
  return Buffer.from(
    `<svg width="${size}" height="${size}" xmlns="http://www.w3.org/2000/svg">` +
      `<circle cx="${half}" cy="${half}" r="${half - RING_WIDTH / 2}" fill="none" ` +
      `stroke="#8fd3ff" stroke-width="${RING_WIDTH}"/></svg>`,
  );
}

/**
 * Builds the welcome card PNG. Returns null when there is no background or no
 * usable avatar, so the caller can fall back to the plain embed.
 */
export async function buildWelcomeCard({ backgroundPath, avatarUrl, avatarBuffer }) {
  const background = backgroundPath && fsSync.existsSync(backgroundPath)
    ? backgroundPath
    : defaultWelcomeBackground();
  if (!background) return null;

  const source = avatarBuffer || (await fetchAvatar(avatarUrl));
  if (!source) return null;

  try {
    const meta = await sharp(background).metadata();
    const width = meta.width || 1024;
    const height = meta.height || 512;
    const avatarSize = Math.max(96, Math.round(width * AVATAR_RATIO));
    const left = Math.round((width - avatarSize) / 2);
    const top = Math.round((height - avatarSize) / 2);

    const avatar = await sharp(source)
      .resize(avatarSize, avatarSize, { fit: 'cover' })
      .composite([{ input: circleMask(avatarSize), blend: 'dest-in' }])
      .png()
      .toBuffer();

    return sharp(background)
      .composite([
        { input: avatar, left, top },
        { input: avatarRing(avatarSize), left, top },
      ])
      .png()
      .toBuffer();
  } catch {
    return null;
  }
}
