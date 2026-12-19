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
  ceiling?: PagePosition;
  ceilingPage?: number;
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

function encodeMarkerPayload(marker: PageMarker, ranges: PageRange[], live: boolean): string {
  const payload: unknown[] = [
    marker.page,
    ranges.map((range) => [
      range.first.dateMs,
      range.first.base,
      range.last.dateMs,
      range.last.base
    ])
  ];
  if (live) payload.push(1);
  if (live && marker.boundary) {
    payload.push([marker.boundary.dateMs, marker.boundary.base]);
  }
  if (marker.ceiling && marker.ceilingPage !== undefined) {
    payload.push([marker.ceiling.dateMs, marker.ceiling.base, marker.ceilingPage]);
  }
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function encodePageMarker(marker: PageMarker): string {
  if (marker.live) {
    return encodeMarkerPayload(marker, [], true);
  }
  const ranges = marker.ranges.slice(-MAX_MARKER_RANGES);
  for (let count = ranges.length; count > 1; count -= 1) {
    const encoded = encodeMarkerPayload(marker, ranges.slice(-count), false);
    if (encoded.length <= MAX_MARKER_LENGTH) return encoded;
  }
  return encodeMarkerPayload(marker, ranges.slice(-1), false);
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

function parseCeiling(
  value: unknown,
  markerPage: number
): { ceiling: PagePosition; ceilingPage: number } | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const ceiling = parsePositionAt(value, 0);
  const ceilingPage = value[2];
  if (
    !ceiling ||
    typeof ceilingPage !== 'number' ||
    !Number.isSafeInteger(ceilingPage) ||
    ceilingPage < markerPage
  ) {
    return null;
  }
  return { ceiling, ceilingPage };
}

export function parsePageMarker(value: string | null): PageMarker | null {
  const parts = parseMarkerParts(value);
  if (
    !parts ||
    parts.length < 2 ||
    parts.length > 5 ||
    typeof parts[0] !== 'number' ||
    !Number.isSafeInteger(parts[0]) ||
    parts[0] <= 0 ||
    !Array.isArray(parts[1])
  ) {
    return null;
  }
  if (parts[2] === 1) {
    if (parts[1].length !== 0) return null;
    const rest = parts.slice(3);
    let offset = 0;
    let boundary: PagePosition | undefined;
    let ceiling: Pick<PageMarker, 'ceiling' | 'ceilingPage'> | null = null;
    const first = rest[0];
    if (Array.isArray(first) && first.length === 2) {
      const parsed = parsePositionAt(first, 0);
      if (!parsed) return null;
      boundary = parsed;
      offset = 1;
    }
    if (offset < rest.length) {
      ceiling = parseCeiling(rest[offset], parts[0]);
      if (!ceiling) return null;
      offset += 1;
    }
    if (offset !== rest.length) return null;
    return {
      page: parts[0],
      ranges: [],
      live: true,
      ...(boundary ? { boundary } : {}),
      ...(ceiling ?? {})
    };
  }
  const ranges = parsePageRanges(parts[1]);
  if (!ranges) return null;
  if (parts.length === 2) {
    return { page: parts[0], ranges: ranges.slice(-MAX_MARKER_RANGES) };
  }
  if (parts.length === 3) {
    const ceiling = parseCeiling(parts[2], parts[0]);
    if (!ceiling) return null;
    return {
      page: parts[0],
      ranges: ranges.slice(-MAX_MARKER_RANGES),
      ...ceiling
    };
  }
  return null;
}
