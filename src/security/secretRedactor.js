const SECRET_PATTERNS = [
  {
    regex: /\bAIza[0-9A-Za-z\-_]{20,}\b/g,
    replacement: '[REDACTED_GEMINI_KEY]',
  },
  {
    regex: /\b(Bot|Bearer)\s+[A-Za-z0-9\-._~+/]+=*/gi,
    replacement: '$1 [REDACTED_TOKEN]',
  },
  {
    regex: /\b[MN][A-Za-z\d]{23,}\.[\w-]{6}\.[\w-]{27,}\b/g,
    replacement: '[REDACTED_DISCORD_TOKEN]',
  },
  {
    regex: /(postgres(?:ql)?:\/\/[^:\s]+:)[^@\s]+(@)/gi,
    replacement: '$1[REDACTED_PASSWORD]$2',
  },
];

export function redactSecrets(input) {
  if (input == null) return input;

  if (typeof input === 'string') {
    return SECRET_PATTERNS.reduce(
      (acc, { regex, replacement }) => acc.replace(regex, replacement),
      input
    );
  }

  if (input instanceof Error) {
    return {
      name: input.name,
      message: redactSecrets(input.message),
      code: input.code,
    };
  }

  if (typeof input === 'object') {
    try {
      return JSON.parse(redactSecrets(JSON.stringify(input)));
    } catch {
      return '[UNSERIALIZABLE_OBJECT]';
    }
  }

  return input;
}
