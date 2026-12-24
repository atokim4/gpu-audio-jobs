import { ifNoneMatch, ifRangeMatches, parseRange } from "./range";

/**
 * Serves one R2 object to an <audio> element. Keys contain the attempt id and are written once, so a URL
 * never changes its content and can be cached for good. `no-transform` keeps proxies from compressing audio,
 * which would break byte ranges.
 */
export async function deliverAudio(bucket: R2Bucket, key: string, request: Request): Promise<Response> {
  const head = await bucket.head(key);
  if (!head) return new Response("Not found", { status: 404 });

  const headers = new Headers({
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=31536000, immutable, no-transform",
    "Content-Type": head.httpMetadata?.contentType ?? "application/octet-stream",
    ETag: head.httpEtag,
    "Last-Modified": head.uploaded.toUTCString(),
    "X-Content-Type-Options": "nosniff",
  });

  if (ifNoneMatch(request.headers.get("If-None-Match"), head.httpEtag)) {
    return new Response(null, { status: 304, headers });
  }

  // Range is only defined for GET.
  const range =
    request.method === "GET" && ifRangeMatches(request.headers.get("If-Range"), head.httpEtag, head.uploaded)
      ? parseRange(request.headers.get("Range"), head.size)
      : "full";

  if (range === "unsatisfiable") {
    headers.set("Content-Range", `bytes */${head.size}`);
    headers.set("Cache-Control", "no-store");
    return new Response(null, { status: 416, headers });
  }

  const length = range === "full" ? head.size : range.end - range.start + 1;
  headers.set("Content-Length", String(length));
  if (range !== "full") headers.set("Content-Range", `bytes ${range.start}-${range.end}/${head.size}`);
  if (request.method === "HEAD") return new Response(null, { status: 200, headers });

  // etagMatches: headers and body must come from the same version of the object.
  const object = await bucket.get(key, {
    onlyIf: { etagMatches: head.etag },
    ...(range === "full" ? {} : { range: { offset: range.start, length } }),
  });
  if (!object || !("body" in object)) return new Response("The file changed, try again", { status: 503 });
  return new Response(object.body.pipeThrough(new FixedLengthStream(length)), {
    status: range === "full" ? 200 : 206,
    headers,
  });
}
