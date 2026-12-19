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

function positionPayload(position: PagePosition | undefined): [number, string] | null {
  return position ? [position.dateMs, position.base] : null;
}

function encodeMarkerPayload(
  page: number,
  ranges: PageRange[],
  live: boolean,
  boundary: PagePosition | undefined,
  ceiling: PagePosition | undefined,
  ceilingPage: number | undefined
): string {
  return Buffer.from(
    JSON.stringify([
      page,
      ranges.map((range) => [
        range.first.dateMs,
        range.first.base,
        range.last.dateMs,
        range.last.base
      ]),
      live ? 1 : 0,
      positionPayload(boundary),
      positionPayload(ceiling),
      ceilingPage ?? null
    ]),
    'utf8'
  ).toString('base64url');
}

export function encodePageMarker(marker: PageMarker): string {
  if (marker.live) {
    return encodeMarkerPayload(
      marker.page,
      [],
      true,
      marker.boundary,
      marker.ceiling,
      marker.ceilingPage
    );
  }
  const ranges = marker.ranges.slice(-MAX_MARKER_RANGES);
  for (let count = ranges.length; count > 1; count -= 1) {
    const encoded = encodeMarkerPayload(
      marker.page,
      ranges.slice(-count),
      false,
      undefined,
      marker.ceiling,
      marker.ceilingPage
    );
    if (encoded.length <= MAX_MARKER_LENGTH) return encoded;
  }
  return encodeMarkerPayload(
    marker.page,
    ranges.slice(-1),
    false,
    undefined,
    marker.ceiling,
    marker.ceilingPage
  );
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

function parseOptionalPosition(value: unknown): PagePosition | null | undefined {
  if (value === null) return undefined;
  if (!Array.isArray(value)) return null;
  return parsePositionAt(value, 0);
}

export function parsePageMarker(value: string | null): PageMarker | null {
  const parts = parseMarkerParts(value);
  if (!parts) return null;
  if (
    !(
      parts.length >= 2 &&
      parts.length <= 6 &&
      typeof parts[0] === 'number' &&
      Number.isSafeInteger(parts[0]) &&
      parts[0] > 0 &&
      Array.isArray(parts[1])
    )
  ) {
    return null;
  }
  if (parts.length === 2) {
    const ranges = parsePageRanges(parts[1]);
    return ranges && ranges.length > 0
      ? { page: parts[0], ranges: ranges.slice(-MAX_MARKER_RANGES) }
      : null;
  }
  if (parts.length === 6 && (parts[2] === 0 || parts[2] === 1)) {
    const live = parts[2] === 1;
    if (live && parts[1].length !== 0) return null;
    let ranges: PageRange[] = [];
    if (!live) {
      const parsed = parsePageRanges(parts[1]);
      if (!parsed) return null;
      ranges = parsed.slice(-MAX_MARKER_RANGES);
    }
    const boundary = parseOptionalPosition(parts[3]);
    const ceiling = parseOptionalPosition(parts[4]);
    if (boundary === null || ceiling === null) return null;
    let ceilingPage: number | undefined;
    if (parts[5] !== null) {
      if (
        typeof parts[5] !== 'number' ||
        !Number.isSafeInteger(parts[5]) ||
        parts[5] <= 0
      ) {
        return null;
      }
      ceilingPage = parts[5];
    }
    if ((ceiling === undefined) !== (ceilingPage === undefined)) return null;
    return {
      page: parts[0],
      ranges,
      ...(live ? { live: true } : {}),
      ...(boundary ? { boundary } : {}),
      ...(ceiling ? { ceiling } : {}),
      ...(ceilingPage !== undefined ? { ceilingPage } : {})
    };
  }
  if (parts.length === 3 || parts.length === 4) {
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
  return null;
}
