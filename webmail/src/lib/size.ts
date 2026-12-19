export const SIZE_PATTERN = /^(\d+(?:\.\d+)?)\s*(?:([kmgt])(?:i?b)?|b)?$/i;
const SIZE_POWERS: Record<string, number> = { '': 0, k: 1, m: 2, g: 3, t: 4 };

export function parseSizeBytes(value: string): number | null {
  const match = SIZE_PATTERN.exec(value.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = (match[2] || '').toLowerCase();
  const bytes = Math.floor(amount * 1024 ** (SIZE_POWERS[unit] ?? 0));
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}
