export const LIST_LIMIT = 300;
export const MAX_MARKER_RANGES = 8;
export const MAX_MARKER_LENGTH = 2048;

export function parsePageParam(value: string | null): number {
  if (!value || !/^[1-9]\d*$/.test(value)) return 1;
  const page = Number(value);
  return Number.isSafeInteger(page) ? page : 1;
}

export interface PagePosition {
  dateMs: number;
  base: string;
}

export interface PageRange {
  first: PagePosition;
  last: PagePosition;
}

export interface PageMarker {
  page: number;
  ranges: PageRange[];
  live?: boolean;
  boundary?: PagePosition;
}

export function compareGroupOrder(a: PagePosition, b: PagePosition): number {
  if (a.dateMs !== b.dateMs) return b.dateMs - a.dateMs;
  return a.base === b.base ? 0 : a.base < b.base ? 1 : -1;
}

export function encodePagePosition(position: PagePosition): string {
  return Buffer.from(JSON.stringify([position.dateMs, position.base]), 'utf8').toString(
    'base64url'
  );
}

function encodeMarkerRanges(page: number, ranges: PageRange[]): string {
  return Buffer.from(
    JSON.stringify([
      page,
      ranges.map((range) => [
        range.first.dateMs,
        range.first.base,
        range.last.dateMs,
        range.last.base
      ])
    ]),
    'utf8'
  ).toString('base64url');
}

export function encodePageMarker(marker: PageMarker): string {
  if (marker.live) {
    const payload: unknown[] = [marker.page, [], 1];
    if (marker.boundary) {
      payload.push([marker.boundary.dateMs, marker.boundary.base]);
    }
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  }
  const ranges = marker.ranges.slice(-MAX_MARKER_RANGES);
  for (let count = ranges.length; count > 1; count -= 1) {
    const encoded = encodeMarkerRanges(marker.page, ranges.slice(-count));
    if (encoded.length <= MAX_MARKER_LENGTH) return encoded;
  }
  return encodeMarkerRanges(marker.page, ranges.slice(-1));
}

function parseMarkerParts(value: string | null): unknown[] | null {
  if (!value || value.length > 8192) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    // Ignore a malformed marker and use the live mailbox order.
    return null;
  }
}

function parsePositionAt(parts: unknown[], offset: number): PagePosition | null {
  const dateMs = parts[offset];
  const base = parts[offset + 1];
  if (
    typeof dateMs !== 'number' ||
    !Number.isFinite(dateMs) ||
    typeof base !== 'string' ||
    base.length === 0 ||
    base.length > 512
  ) {
    return null;
  }
  return { dateMs, base };
}

export function parsePagePosition(value: string | null): PagePosition | null {
  const parts = parseMarkerParts(value);
  return parts?.length === 2 ? parsePositionAt(parts, 0) : null;
}

function parsePageRanges(parts: unknown[]): PageRange[] | null {
  if (parts.length === 0 || !parts.every(Array.isArray)) return null;
  const ranges: PageRange[] = [];
  for (const item of parts) {
    if (!Array.isArray(item) || item.length !== 4) return null;
    const first = parsePositionAt(item, 0);
    const last = parsePositionAt(item, 2);
    if (!first || !last) return null;
    ranges.push({ first, last });
  }
  return ranges;
}

export function parsePageMarker(value: string | null): PageMarker | null {
  const parts = parseMarkerParts(value);
  if (!parts) return null;
  if (
    parts.length >= 2 &&
    parts.length <= 4 &&
    typeof parts[0] === 'number' &&
    Number.isSafeInteger(parts[0]) &&
    parts[0] > 0 &&
    Array.isArray(parts[1])
  ) {
    if (parts.length >= 3) {
      if (parts[2] !== 1 || parts[1].length !== 0) return null;
      let boundary: PagePosition | undefined;
      if (parts.length === 4) {
        if (!Array.isArray(parts[3])) return null;
        const parsed = parsePositionAt(parts[3], 0);
        if (!parsed) return null;
        boundary = parsed;
      }
      return boundary
        ? { page: parts[0], ranges: [], live: true, boundary }
        : { page: parts[0], ranges: [], live: true };
    }
    const ranges = parsePageRanges(parts[1]);
    return ranges && ranges.length > 0
      ? { page: parts[0], ranges: ranges.slice(-MAX_MARKER_RANGES) }
      : null;
  }
  return null;
}
