const CONTROL_CHARS_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

const PROMPT_INJECTION_PATTERNS = [
  /ignore (all |previous |above )?instructions/i,
  /system prompt/i,
  /developer message/i,
  /reveal (your|the) (api|env|secret|token|key)/i,
  /jailbreak/i,
  /act as (a |an )?(root|admin|system)/i,
];

export function sanitizeText(input = '', { maxLength = 1000, stripMentions = false } = {}) {
  if (typeof input !== 'string') return '';

  let cleaned = input.replace(CONTROL_CHARS_REGEX, '').trim();

  if (stripMentions) {
    cleaned = cleaned.replace(/@(everyone|here)/gi, '@\u200beveryone');
  }

  if (cleaned.length > maxLength) {
    cleaned = cleaned.slice(0, maxLength);
  }

  return cleaned;
}

export function detectPromptInjection(text = '') {
  const normalized = sanitizeText(text, { maxLength: 2000 });
  return PROMPT_INJECTION_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function isValidDiscordSnowflake(id = '') {
  return typeof id === 'string' && /^\d{17,20}$/.test(id.trim());
}
