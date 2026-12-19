export const THEME_STORAGE_KEY = 'nanomail-theme';

export const THEMES = [
  {
    id: 'light',
    name: 'Classic Light',
    hint: 'Warm paper with deep teal.',
    color: '#123b39'
  },
  {
    id: 'aero',
    name: 'Dark Aero Glass',
    hint: 'Deep blue glass with a cyan glow.',
    color: '#061426'
  },
  {
    id: 'adwaita',
    name: 'Dark Adwaita Glass',
    hint: 'Charcoal glass with a calm blue accent.',
    color: '#1b1b1f'
  },
  {
    id: 'candy',
    name: 'CandyCrush Gloss',
    hint: 'Royal purple with glossy candy colors.',
    color: '#34105e'
  }
] as const;

export type ThemeId = (typeof THEMES)[number]['id'];

const THEME_IDS = new Set<string>(THEMES.map((theme) => theme.id));

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string' && THEME_IDS.has(value);
}

export function readStoredTheme(): ThemeId {
  if (typeof document === 'undefined') return 'light';
  const fromAttribute = document.documentElement.dataset.theme;
  if (isThemeId(fromAttribute)) return fromAttribute;
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (isThemeId(stored)) return stored;
  } catch {
    // Browser storage can be blocked. Keep the default theme.
  }
  return 'light';
}

export function applyTheme(id: ThemeId): void {
  if (id === 'light') {
    delete document.documentElement.dataset.theme;
  } else {
    document.documentElement.dataset.theme = id;
  }
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, id);
  } catch {
    // Browser storage can be blocked. The theme still applies for this page.
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  const chosen = THEMES.find((theme) => theme.id === id);
  if (meta && chosen) meta.setAttribute('content', chosen.color);
}
