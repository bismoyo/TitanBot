const SCAM_KEYWORDS = [
  'mrbeast',
  'mr beast',
  'free nitro',
  'nitro gratis',
  'gift card',
  'claim reward',
  'you won',
  'airdrop claim',
];

const SUSPICIOUS_DOMAINS = [
  'discord-nitro',
  'steamcommunity-gift',
  'free-nitro',
  'mrbeast-giveaway',
];

const URL_REGEX = /https?:\/\/[^\s<>]+/gi;

export function detectScamMessage(content = '') {
  const text = String(content || '').toLowerCase();
  if (!text.trim()) return { flagged: false, reasons: [] };

  const reasons = [];

  const matchedKeywords = SCAM_KEYWORDS.filter((kw) => text.includes(kw));
  const urls = text.match(URL_REGEX) || [];

  const hasSuspiciousDomain = urls.some((rawUrl) => {
    try {
      const { hostname } = new URL(rawUrl);
      return SUSPICIOUS_DOMAINS.some((bad) => hostname.includes(bad));
    } catch {
      return false;
    }
  });

  // Biasanya scam "MrBeast" menggabungkan nama/giveaway + link atau ajakan klaim
  const mentionsBeastOrGiveaway =
    matchedKeywords.includes('mrbeast') ||
    matchedKeywords.includes('mr beast') ||
    text.includes('giveaway');

  if (hasSuspiciousDomain) {
    reasons.push('suspicious_domain');
  }

  if (mentionsBeastOrGiveaway && (urls.length > 0 || text.includes('claim') || text.includes('dm'))) {
    reasons.push('mrbeast_scam_pattern');
  }

  if (matchedKeywords.some((kw) => kw.includes('nitro') || kw.includes('gift card')) && urls.length > 0) {
    reasons.push('nitro_phishing_link');
  }

  return {
    flagged: reasons.length > 0,
    reasons,
    urls,
  };
}
