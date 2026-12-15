import assert from "node:assert/strict";
import { test } from "node:test";

import { parseByteRange, serveObject } from "../src/objects.ts";
import { FakeBucket } from "./fake-bucket.ts";

const AUDIO = new Uint8Array(Array.from({ length: 100 }, (_, index) => index));
const bucket = new FakeBucket({ "episodes/2026-12-12/episode.mp3": AUDIO, "feed/cover-v1.jpg": "jpeg" });
const KEY = "episodes/2026-12-12/episode.mp3";

function serve(method: string, range?: string, key = KEY) {
  const headers = range ? { range } : undefined;
  return serveObject(new Request(`https://podcast.example.com/${key}`, { method, headers }), bucket as unknown as R2Bucket, key, "public, max-age=3600");
}

test("range: the forms podcast apps send", () => {
  assert.deepEqual(parseByteRange("bytes=0-9", 100), { start: 0, end: 9 });
  assert.deepEqual(parseByteRange("bytes=0-", 100), { start: 0, end: 99 });
  assert.deepEqual(parseByteRange("bytes=90-", 100), { start: 90, end: 99 });
  assert.deepEqual(parseByteRange("bytes=-10", 100), { start: 90, end: 99 });
  assert.deepEqual(parseByteRange("bytes=-500", 100), { start: 0, end: 99 });
  assert.deepEqual(parseByteRange("bytes=50-5000", 100), { start: 50, end: 99 });
});

test("range: unsatisfiable only when well formed and outside the object", () => {
  assert.equal(parseByteRange("bytes=100-", 100), "unsatisfiable");
  assert.equal(parseByteRange("bytes=500-600", 100), "unsatisfiable");
  assert.equal(parseByteRange("bytes=-0", 100), "unsatisfiable");
});

test("range: anything we do not honour is ignored, not rejected (RFC 9110)", () => {
  assert.equal(parseByteRange(null, 100), null);
  assert.equal(parseByteRange("items=0-5", 100), null);
  assert.equal(parseByteRange("bytes=0-5,10-15", 100), null);
  assert.equal(parseByteRange("bytes=9-2", 100), null);
  assert.equal(parseByteRange("bytes=-", 100), null);
  assert.equal(parseByteRange("bytes=a-b", 100), null);
});

test("GET serves the whole file with the headers Apple and Spotify probe", async () => {
  const response = await serve("GET");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("accept-ranges"), "bytes");
  assert.equal(response.headers.get("content-type"), "audio/mpeg");
  assert.equal(response.headers.get("content-length"), "100");
  assert.equal(response.headers.get("cache-control"), "public, max-age=3600");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), AUDIO);
});

test("HEAD answers like GET with no body", async () => {
  const response = await serve("HEAD");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-length"), "100");
  assert.equal(response.headers.get("accept-ranges"), "bytes");
  assert.equal((await response.arrayBuffer()).byteLength, 0);
});

test("a range request gets exactly those bytes with 206 and a Content-Range", async () => {
  const response = await serve("GET", "bytes=10-19");
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), "bytes 10-19/100");
  assert.equal(response.headers.get("content-length"), "10");
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
});

test("a suffix range returns the tail", async () => {
  const response = await serve("GET", "bytes=-4");
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), "bytes 96-99/100");
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [96, 97, 98, 99]);
});

test("HEAD with a range reports the slice without a body", async () => {
  const response = await serve("HEAD", "bytes=0-9");
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-length"), "10");
});

test("a range past the end is a 416 that says how big the file is", async () => {
  const response = await serve("GET", "bytes=200-");
  assert.equal(response.status, 416);
  assert.equal(response.headers.get("content-range"), "bytes */100");
});

test("a missing object is a 404 and other methods are refused", async () => {
  assert.equal((await serve("GET", undefined, "episodes/2026-01-01/episode.mp3")).status, 404);
  const post = await serve("POST");
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET, HEAD");
});

test("the type comes from the extension when R2 stored none", async () => {
  const response = await serve("GET", undefined, "feed/cover-v1.jpg");
  assert.equal(response.headers.get("content-type"), "image/jpeg");
});
