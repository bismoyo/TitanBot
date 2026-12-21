// Composes the welcome card: the server's welcome background with the member's
// Discord avatar centered on it as a round picture.
// Background: the guild's saved welcome image, else the branded default in
// assets/branding/welcome-default.jpg (committed to the repo so Railway has it
// after every deploy; assets/welcome/ is git-ignored and wiped on redeploy).
import fsSync from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const AVATAR_RATIO = 0.3; // avatar diameter as a share of the banner width
const RING_WIDTH = 4;
const DEFAULT_WELCOME_BACKGROUND = path.resolve('assets/branding/welcome-default.jpg');
const DEFAULT_GOODBYE_BACKGROUND = path.resolve('assets/branding/goodbye-default.jpg');
const DEFAULT_INVITE_BACKGROUND = path.resolve('assets/branding/invite-default.jpg');

export function defaultWelcomeBackground() {
  return fsSync.existsSync(DEFAULT_WELCOME_BACKGROUND) ? DEFAULT_WELCOME_BACKGROUND : null;
}

export function defaultGoodbyeBackground() {
  return fsSync.existsSync(DEFAULT_GOODBYE_BACKGROUND) ? DEFAULT_GOODBYE_BACKGROUND : null;
}

export function defaultInviteBackground() {
  return fsSync.existsSync(DEFAULT_INVITE_BACKGROUND) ? DEFAULT_INVITE_BACKGROUND : null;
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
 * Builds a member card PNG (avatar centered on the banner). Returns null when
 * there is no background or no usable avatar, so the caller can fall back to
 * the plain embed.
 */
async function buildCard({ backgroundPath, avatarUrl, avatarBuffer, fallbackBackground, avatarAnchor = { x: 0.5, y: 0.5 }, showAvatar = true }) {
  const background = backgroundPath && fsSync.existsSync(backgroundPath)
    ? backgroundPath
    : fallbackBackground;
  if (!background) return null;

  const source = avatarBuffer || (await fetchAvatar(avatarUrl));
  if (!source) return null;

  try {
    // Banner-only mode: the image is sent as is, without the avatar overlay.
    if (!showAvatar) return sharp(background).png().toBuffer();

    const meta = await sharp(background).metadata();
    const width = meta.width || 1024;
    const height = meta.height || 512;
    const avatarSize = Math.max(96, Math.round(width * AVATAR_RATIO));
    const left = Math.min(Math.max(Math.round(width * avatarAnchor.x - avatarSize / 2), 0), width - avatarSize);
    const top = Math.min(Math.max(Math.round(height * avatarAnchor.y - avatarSize / 2), 0), height - avatarSize);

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

export function buildWelcomeCard(options) {
  return buildCard({ ...options, fallbackBackground: defaultWelcomeBackground() });
}

export function buildGoodbyeCard(options) {
  return buildCard({ ...options, fallbackBackground: defaultGoodbyeBackground() });
}

export function buildInviteCard(options) {
  return buildCard({ ...options, fallbackBackground: defaultInviteBackground() });
}
