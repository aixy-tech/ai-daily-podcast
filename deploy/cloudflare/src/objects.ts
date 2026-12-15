/**
 * Serving R2 objects the way podcast apps need them: HEAD and byte ranges.
 *
 * Apple and Spotify probe the audio with HEAD and seek with `Range`; a server that answers 200
 * to everything makes them report "can't download episodes" or refuse to scrub. No Workers
 * runtime import here, so `npm test` covers it under Node.
 */

export type ByteRange = { start: number; end: number };

/**
 * `null` means "serve the whole object": no header, or one we do not honour. Per RFC 9110 an
 * unparseable `Range` (or several ranges, which podcast apps never send) is ignored rather than
 * rejected; only a well-formed range that falls outside the object is a 416.
 */
export function parseByteRange(header: string | null, size: number): ByteRange | "unsatisfiable" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, first, last] = match as unknown as [string, string, string];
  if (first === "" && last === "") return null;
  if (first === "") {
    const suffix = Number(last);
    if (suffix === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(size - suffix, 0), end: size - 1 };
  }
  const start = Number(first);
  if (start >= size) return "unsatisfiable";
  const end = last === "" ? size - 1 : Math.min(Number(last), size - 1);
  return end < start ? null : { start, end };
}

const CONTENT_TYPES: Record<string, string> = {
  mp3: "audio/mpeg",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  json: "application/json",
  md: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
};

function contentTypeFor(object: R2Object): string {
  const stored = object.httpMetadata?.contentType;
  if (stored) return stored;
  const extension = object.key.split(".").pop()?.toLowerCase() ?? "";
  return CONTENT_TYPES[extension] ?? "application/octet-stream";
}

function notFound(key: string): Response {
  return new Response(JSON.stringify({ error: "not found", key }, null, 2), {
    status: 404,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export async function serveObject(
  request: Request,
  bucket: R2Bucket,
  key: string,
  cacheControl: string,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("use GET or HEAD", { status: 405, headers: { allow: "GET, HEAD" } });
  }
  const head = await bucket.head(key);
  if (!head) return notFound(key);

  const range = parseByteRange(request.headers.get("range"), head.size);
  const headers = new Headers({
    "content-type": contentTypeFor(head),
    "accept-ranges": "bytes",
    "cache-control": cacheControl,
    etag: head.httpEtag,
  });
  if (range === "unsatisfiable") {
    headers.set("content-range", `bytes */${head.size}`);
    return new Response(null, { status: 416, headers });
  }

  const length = range ? range.end - range.start + 1 : head.size;
  headers.set("content-length", String(length));
  if (range) headers.set("content-range", `bytes ${range.start}-${range.end}/${head.size}`);
  const status = range ? 206 : 200;
  if (request.method === "HEAD") return new Response(null, { status, headers });

  const object = await bucket.get(key, range ? { range: { offset: range.start, length } } : undefined);
  if (!object) return notFound(key);
  return new Response(object.body, { status, headers });
}
