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
    const wordBoundaryRegex = new RegExp(`(?:^|\\b|\\s)${cleanWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|\\b|\\s)`, 'i');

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
