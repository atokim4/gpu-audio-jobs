export type ByteRange = { start: number; end: number };

/**
 * Parses a Range header against a known size (RFC 9110, section 14).
 * "full" covers no header, other units, bad syntax and multi-range: a server may ignore those and send 200.
 */
export function parseRange(header: string | null, size: number): ByteRange | "full" | "unsatisfiable" {
  if (!header) return "full";
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return "full";
  const [, first = "", last = ""] = match;
  if (first === "" && last === "") return "full";
  if (first === "") {
    const suffix = Number(last);
    if (suffix === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  if (last !== "" && Number(last) < start) return "full";
  if (start >= size) return "unsatisfiable";
  return { start, end: last === "" ? size - 1 : Math.min(Number(last), size - 1) };
}

/** If-Range: the range only counts if the file is still the one the player started with. */
export function ifRangeMatches(header: string | null, httpEtag: string, uploaded: Date): boolean {
  if (!header) return true;
  if (header.startsWith("W/")) return false; // needs a strong validator
  if (header.startsWith('"')) return header === httpEtag;
  const date = Date.parse(header);
  return Number.isFinite(date) && Math.floor(uploaded.getTime() / 1000) * 1000 === date;
}

export function ifNoneMatch(header: string | null, httpEtag: string): boolean {
  if (!header) return false;
  return header.split(",").some((tag) => tag.trim() === "*" || tag.trim().replace(/^W\//, "") === httpEtag);
}
