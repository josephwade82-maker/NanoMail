// Allowlist sanitizer for untrusted HTML mail.
// It rebuilds output from allowed tags, allowed attributes and escaped text,
// so an HTML parser cannot turn mail content into active markup.

const ALLOWED_TAGS = new Set([
  'a',
  'article',
  'aside',
  'b',
  'big',
  'blockquote',
  'br',
  'caption',
  'center',
  'code',
  'col',
  'colgroup',
  'dd',
  'del',
  'div',
  'dl',
  'dt',
  'em',
  'figcaption',
  'figure',
  'font',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'i',
  'img',
  'ins',
  'li',
  'main',
  'mark',
  'nav',
  'ol',
  'p',
  'pre',
  's',
  'section',
  'small',
  'span',
  'strike',
  'strong',
  'sub',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'u',
  'ul',
  'wbr'
]);

const VOID_TAGS = new Set(['br', 'col', 'hr', 'img', 'wbr']);

// These elements are never rendered, or are parsed as raw text or foreign
// content. Drop their content as well as their tags.
const DROP_CONTENT_TAGS = new Set([
  'applet',
  'audio',
  'button',
  'iframe',
  'math',
  'noembed',
  'noframes',
  'noscript',
  'object',
  'optgroup',
  'option',
  'plaintext',
  'script',
  'select',
  'style',
  'svg',
  'template',
  'textarea',
  'title',
  'video',
  'xmp'
]);

const BASE_ATTRS = new Set(['title', 'dir', 'lang', 'style']);

const TAG_ATTRS = {
  a: new Set(['href', 'name']),
  img: new Set(['src', 'alt', 'width', 'height']),
  p: new Set(['align']),
  div: new Set(['align']),
  h1: new Set(['align']),
  h2: new Set(['align']),
  h3: new Set(['align']),
  h4: new Set(['align']),
  h5: new Set(['align']),
  h6: new Set(['align']),
  table: new Set([
    'width',
    'height',
    'cellpadding',
    'cellspacing',
    'border',
    'align',
    'bgcolor'
  ]),
  caption: new Set(['align']),
  thead: new Set(['align', 'valign']),
  tbody: new Set(['align', 'valign']),
  tfoot: new Set(['align', 'valign']),
  tr: new Set(['align', 'valign', 'bgcolor', 'height']),
  td: new Set(['colspan', 'rowspan', 'width', 'height', 'align', 'valign', 'bgcolor']),
  th: new Set(['colspan', 'rowspan', 'width', 'height', 'align', 'valign', 'bgcolor']),
  col: new Set(['span', 'width', 'align', 'valign']),
  colgroup: new Set(['span', 'width', 'align', 'valign']),
  font: new Set(['color', 'face', 'size']),
  hr: new Set(['width', 'size', 'align']),
  ol: new Set(['start', 'type']),
  ul: new Set(['type']),
  li: new Set(['value'])
};

const NAMED_ENTITIES = new Map([
  ['amp', '&'],
  ['AMP', '&'],
  ['lt', '<'],
  ['LT', '<'],
  ['gt', '>'],
  ['GT', '>'],
  ['quot', '"'],
  ['QUOT', '"'],
  ['apos', "'"],
  ['nbsp', '\u00a0'],
  ['colon', ':'],
  ['Colon', ':'],
  ['Tab', '\t'],
  ['NewLine', '\n'],
  ['sol', '/'],
  ['bsol', '\\'],
  ['period', '.'],
  ['comma', ','],
  ['semi', ';'],
  ['excl', '!'],
  ['quest', '?'],
  ['num', '#'],
  ['dollar', '$'],
  ['percnt', '%'],
  ['lpar', '('],
  ['rpar', ')'],
  ['ast', '*'],
  ['midast', '*'],
  ['plus', '+'],
  ['equals', '='],
  ['commat', '@'],
  ['lsqb', '['],
  ['lbrack', '['],
  ['rsqb', ']'],
  ['rbrack', ']'],
  ['Hat', '^'],
  ['lowbar', '_'],
  ['UnderBar', '_'],
  ['grave', '`'],
  ['DiacriticalGrave', '`'],
  ['lcub', '{'],
  ['lbrace', '{'],
  ['rcub', '}'],
  ['rbrace', '}'],
  ['verbar', '|'],
  ['vert', '|'],
  ['VerticalLine', '|'],
  ['tilde', '~']
]);

const STYLE_PROPERTIES = new Set([
  'background-color',
  'border',
  'border-bottom',
  'border-collapse',
  'border-color',
  'border-left',
  'border-radius',
  'border-right',
  'border-spacing',
  'border-style',
  'border-top',
  'border-width',
  'clear',
  'color',
  'display',
  'float',
  'font',
  'font-family',
  'font-size',
  'font-style',
  'font-variant',
  'font-weight',
  'height',
  'letter-spacing',
  'line-height',
  'list-style-position',
  'list-style-type',
  'margin',
  'margin-bottom',
  'margin-left',
  'margin-right',
  'margin-top',
  'max-height',
  'max-width',
  'min-height',
  'min-width',
  'opacity',
  'overflow',
  'padding',
  'padding-bottom',
  'padding-left',
  'padding-right',
  'padding-top',
  'table-layout',
  'text-align',
  'text-decoration',
  'text-decoration-color',
  'text-decoration-line',
  'text-indent',
  'text-transform',
  'vertical-align',
  'visibility',
  'white-space',
  'width',
  'word-spacing'
]);

/**
 * @param {string=} ch
 * @returns {boolean}
 */
function isAsciiLetter(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * @param {string=} ch
 * @returns {boolean}
 */
function isAsciiDigit(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

/**
 * @param {string} ch
 * @returns {boolean}
 */
function isTagNameChar(ch) {
  return isAsciiLetter(ch) || isAsciiDigit(ch) || ch === '-';
}

/**
 * @param {string} ch
 * @returns {boolean}
 */
function isSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\f' || ch === '\r';
}

/**
 * @param {number} value
 * @returns {string}
 */
function codePointToString(value) {
  if (
    !Number.isInteger(value) ||
    value <= 0 ||
    value > 0x10ffff ||
    (value >= 0xd800 && value <= 0xdfff)
  ) {
    return '\uFFFD';
  }
  return String.fromCodePoint(value);
}

/**
 * Decode HTML character references once. Unknown references stay literal and
 * are escaped again on output, so they cannot become active markup later.
 * @param {string} input
 * @returns {string}
 */
function decodeEntities(input) {
  if (!input.includes('&')) return input;
  return input.replace(
    /&(?:#(?:[xX]([0-9a-fA-F]+)|([0-9]+));?|([A-Za-z][A-Za-z0-9]+);)/g,
    (match, hex, dec, name) => {
      if (hex !== undefined) return codePointToString(parseInt(hex, 16));
      if (dec !== undefined) return codePointToString(parseInt(dec, 10));
      if (name !== undefined) {
        const mapped = NAMED_ENTITIES.get(name);
        if (mapped !== undefined) return mapped;
      }
      return match;
    }
  );
}

/**
 * @param {string} text
 * @returns {string}
 */
function escapeText(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * @param {string} value
 * @returns {string}
 */
function escapeAttr(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Only allow absolute links and images with explicit safe schemes. Relative
 * links are refused because the iframe document inherits the app origin.
 * @param {string} value
 * @param {'link' | 'image'} kind
 * @returns {string | null}
 */
function sanitizeUrl(value, kind) {
  const candidate = value.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');
  if (!candidate) return null;
  if (/[\u0000-\u001f\u007f]/.test(candidate)) return null;
  if (candidate.startsWith('#')) {
    return kind === 'link' ? candidate : null;
  }
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(candidate);
  if (!match) return null;
  const scheme = match[1].toLowerCase();
  if (kind === 'image') {
    if (scheme === 'http' || scheme === 'https') return candidate;
    if (/^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(candidate)) {
      return candidate;
    }
    return null;
  }
  if (scheme === 'http' || scheme === 'https' || scheme === 'mailto' || scheme === 'tel') {
    return candidate;
  }
  return null;
}

/**
 * Keep only simple style declarations. Functions, escapes, comments, at-rules
 * and URL values are rejected, so CSS cannot load remote resources.
 * @param {string} raw
 * @returns {string | null}
 */
function sanitizeStyle(raw) {
  if (!raw || raw.length > 4096) return null;
  const declarations = raw.split(';');
  if (declarations.length > 40) return null;
  const kept = [];
  for (const declaration of declarations) {
    const colon = declaration.indexOf(':');
    if (colon <= 0) continue;
    const property = declaration.slice(0, colon).trim().toLowerCase();
    const value = declaration.slice(colon + 1).trim();
    if (!STYLE_PROPERTIES.has(property)) continue;
    if (!value || value.length > 200) continue;
    if (!/^[A-Za-z0-9#%.,\s_!+\/-]+$/.test(value)) continue;
    if (/\b(?:url|expression|javascript|vbscript|behavior|import)\b/i.test(value)) continue;
    kept.push(`${property}: ${value}`);
  }
  return kept.length > 0 ? kept.join('; ') : null;
}

/**
 * @param {string} tag
 * @param {string} name
 * @param {string} value
 * @returns {string | null}
 */
function sanitizeAttribute(tag, name, value) {
  if (name === 'href') return sanitizeUrl(value, 'link');
  if (name === 'src') return sanitizeUrl(value, 'image');
  if (name === 'style') return sanitizeStyle(value);
  if (name === 'title' || name === 'alt') return value;
  if (name === 'dir') {
    const normalized = value.trim().toLowerCase();
    return normalized === 'ltr' || normalized === 'rtl' || normalized === 'auto'
      ? normalized
      : null;
  }
  if (name === 'lang') {
    const normalized = value.trim();
    return /^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*$/.test(normalized) ? normalized : null;
  }
  if (name === 'width' || name === 'height') {
    const normalized = value.trim();
    return /^\d{1,4}(?:\.\d{1,2})?%?$/.test(normalized) ? normalized : null;
  }
  if (
    name === 'colspan' ||
    name === 'rowspan' ||
    name === 'span' ||
    name === 'cellpadding' ||
    name === 'cellspacing' ||
    name === 'border'
  ) {
    const normalized = value.trim();
    return /^\d{1,3}$/.test(normalized) ? normalized : null;
  }
  if (name === 'align') {
    const normalized = value.trim().toLowerCase();
    return ['left', 'right', 'center', 'justify', 'top', 'middle', 'bottom'].includes(normalized)
      ? normalized
      : null;
  }
  if (name === 'valign') {
    const normalized = value.trim().toLowerCase();
    return ['top', 'middle', 'bottom', 'baseline'].includes(normalized) ? normalized : null;
  }
  if (name === 'bgcolor' || name === 'color') {
    const normalized = value.trim();
    return /^(?:#[0-9a-fA-F]{3,8}|[A-Za-z]{1,20}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\))$/.test(
      normalized
    )
      ? normalized
      : null;
  }
  if (name === 'face') {
    const normalized = value.trim();
    return /^[A-Za-z0-9 ,._-]{1,100}$/.test(normalized) ? normalized : null;
  }
  if (name === 'size') {
    const normalized = value.trim();
    if (tag === 'hr') return /^\d{1,3}$/.test(normalized) ? normalized : null;
    return /^[+-]?\d{1,2}$/.test(normalized) ? normalized : null;
  }
  if (name === 'start' || name === 'value') {
    const normalized = value.trim();
    return /^[+-]?\d{1,6}$/.test(normalized) ? normalized : null;
  }
  if (name === 'type') {
    const normalized = value.trim();
    if (tag === 'ol') return /^[1aAiI]$/.test(normalized) ? normalized : null;
    if (tag === 'ul') return /^(?:disc|circle|square)$/i.test(normalized) ? normalized.toLowerCase() : null;
    return null;
  }
  if (name === 'name') {
    const normalized = value.trim();
    return /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/.test(normalized) ? normalized : null;
  }
  return null;
}

/**
 * @param {string} tag
 * @param {[string, string][]} attrs
 * @returns {string}
 */
function renderAttributes(tag, attrs) {
  /** @type {Set<string> | undefined} */
  const allowed = TAG_ATTRS[/** @type {keyof typeof TAG_ATTRS} */ (tag)];
  let output = '';
  for (const [name, rawValue] of attrs) {
    if (!BASE_ATTRS.has(name) && !(allowed && allowed.has(name))) continue;
    const clean = sanitizeAttribute(tag, name, decodeEntities(rawValue));
    if (clean === null) continue;
    output += ` ${name}="${escapeAttr(clean)}"`;
  }
  return output;
}

/**
 * Find the end of a tag at or after pos, while respecting quoted values.
 * @param {string} s
 * @param {number} pos
 * @returns {number}
 */
function findTagEnd(s, pos) {
  let quote = '';
  for (let i = pos; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i + 1;
    }
  }
  return -1;
}

/**
 * Parse a start or end tag that begins at start.
 * @param {string} s
 * @param {number} start
 * @param {boolean} isEnd
 * @returns {{ name: string, attrs: [string, string][], selfClosing: boolean, end: number } | null}
 */
function parseTag(s, start, isEnd) {
  let pos = start + (isEnd ? 2 : 1);
  if (!isAsciiLetter(s[pos] || '')) return null;
  const nameStart = pos;
  pos += 1;
  while (pos < s.length && isTagNameChar(s[pos])) pos += 1;
  const name = s.slice(nameStart, pos).toLowerCase();
  /** @type {[string, string][]} */
  const attrs = [];
  const seen = new Set();
  let closed = false;
  let selfClosing = false;

  while (pos < s.length) {
    while (pos < s.length && isSpace(s[pos])) pos += 1;
    if (pos >= s.length) break;
    if (s[pos] === '>') {
      pos += 1;
      closed = true;
      break;
    }
    if (s[pos] === '/') {
      if (s[pos + 1] === '>') {
        selfClosing = true;
        pos += 2;
        closed = true;
        break;
      }
      pos += 1;
      continue;
    }
    if (isEnd) {
      const end = findTagEnd(s, pos);
      if (end === -1) {
        pos = s.length;
        break;
      }
      pos = end;
      closed = true;
      break;
    }

    const attrStart = pos;
    while (
      pos < s.length &&
      !isSpace(s[pos]) &&
      s[pos] !== '=' &&
      s[pos] !== '/' &&
      s[pos] !== '>'
    ) {
      pos += 1;
    }
    let attrName = s.slice(attrStart, pos).toLowerCase();
    if (pos === attrStart) {
      attrName = s[pos].toLowerCase();
      pos += 1;
    }
    while (pos < s.length && isSpace(s[pos])) pos += 1;
    let attrValue = '';
    if (pos < s.length && s[pos] === '=') {
      pos += 1;
      while (pos < s.length && isSpace(s[pos])) pos += 1;
      if (pos < s.length && (s[pos] === '"' || s[pos] === "'")) {
        const quote = s[pos];
        pos += 1;
        const valueStart = pos;
        const endQuote = s.indexOf(quote, pos);
        if (endQuote === -1) {
          pos = s.length;
          break;
        }
        attrValue = s.slice(valueStart, endQuote);
        pos = endQuote + 1;
      } else {
        const valueStart = pos;
        while (pos < s.length && !isSpace(s[pos]) && s[pos] !== '>') pos += 1;
        attrValue = s.slice(valueStart, pos);
      }
    }
    if (attrName && !seen.has(attrName)) {
      seen.add(attrName);
      attrs.push([attrName, attrValue]);
    }
  }

  if (!closed) return null;
  return { name, attrs, selfClosing, end: pos };
}

/**
 * Find the end of the closing tag for a dropped element.
 * @param {string} s
 * @param {string} tagName
 * @param {number} from
 * @returns {number}
 */
function findClosingTag(s, tagName, from) {
  const re = new RegExp(`</${tagName}(?=[\\s/>])`, 'gi');
  re.lastIndex = from;
  const match = re.exec(s);
  if (!match) return -1;
  const end = findTagEnd(s, match.index + match[0].length);
  return end === -1 ? s.length : end;
}

/**
 * Sanitize untrusted HTML mail with a strict tag, attribute and URL allowlist.
 * Text is escaped and tags are rebuilt, so output only contains known-safe
 * markup.
 * @param {string} input
 * @returns {string}
 */
export function sanitizeHtml(input) {
  if (typeof input !== 'string' || input.length === 0) return '';
  const s = input;
  /** @type {string[]} */
  const parts = [];
  /** @type {string[]} */
  const openTags = [];
  let i = 0;

  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt === -1) {
      const text = s.slice(i);
      if (text) parts.push(escapeText(decodeEntities(text)));
      break;
    }
    if (lt > i) {
      parts.push(escapeText(decodeEntities(s.slice(i, lt))));
    }
    i = lt;
    const next = s[i + 1] || '';

    if (next === '!') {
      if (s.startsWith('<!-->', i)) {
        i += 5;
        continue;
      }
      if (s.startsWith('<!--->', i)) {
        i += 6;
        continue;
      }
      if (s.startsWith('<!--', i)) {
        const normalEnd = s.indexOf('-->', i + 4);
        const bangEnd = s.indexOf('--!>', i + 4);
        if (normalEnd === -1 || (bangEnd !== -1 && bangEnd < normalEnd)) {
          if (bangEnd === -1) {
            i = s.length;
            break;
          }
          i = bangEnd + 4;
        } else {
          i = normalEnd + 3;
        }
      } else {
        const end = s.indexOf('>', i + 2);
        i = end === -1 ? s.length : end + 1;
      }
      continue;
    }

    if (next === '?') {
      const end = s.indexOf('>', i + 2);
      i = end === -1 ? s.length : end + 1;
      continue;
    }

    if (next === '/') {
      if (!isAsciiLetter(s[i + 2] || '')) {
        const end = s.indexOf('>', i + 2);
        i = end === -1 ? s.length : end + 1;
        continue;
      }
      const parsed = parseTag(s, i, true);
      if (!parsed) {
        i = s.length;
        break;
      }
      i = parsed.end;
      if (ALLOWED_TAGS.has(parsed.name) && !VOID_TAGS.has(parsed.name)) {
        const index = openTags.lastIndexOf(parsed.name);
        if (index !== -1) {
          while (openTags.length > index) {
            const closing = openTags.pop();
            if (closing) parts.push(`</${closing}>`);
          }
        }
      }
      continue;
    }

    if (isAsciiLetter(next)) {
      const parsed = parseTag(s, i, false);
      if (!parsed) {
        i = s.length;
        break;
      }
      i = parsed.end;
      const { name } = parsed;
      if (DROP_CONTENT_TAGS.has(name)) {
        if ((name === 'svg' || name === 'math') && parsed.selfClosing) {
          continue;
        }
        if (name === 'plaintext') {
          i = s.length;
          break;
        }
        const closeEnd = findClosingTag(s, name, i);
        if (closeEnd === -1) {
          i = s.length;
          break;
        }
        i = closeEnd;
        continue;
      }
      if (ALLOWED_TAGS.has(name)) {
        const attrs = renderAttributes(name, parsed.attrs);
        parts.push(`<${name}${attrs}>`);
        if (!VOID_TAGS.has(name)) openTags.push(name);
      }
      continue;
    }

    // A '<' that does not start markup is plain text in browsers.
    parts.push('&lt;');
    i += 1;
  }

  while (openTags.length > 0) {
    const tag = openTags.pop();
    if (tag) parts.push(`</${tag}>`);
  }
  return parts.join('');
}
