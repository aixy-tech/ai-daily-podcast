import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import {
  buildFeed,
  cdata,
  loadEpisodes,
  notesToHtml,
  parseEpisodeMeta,
  readFeedConfig,
  xmlEscape,
} from "../src/feed.ts";
import type { FeedConfig, FeedEpisode, FeedSettings } from "../src/feed.ts";
import { FakeBucket } from "./fake-bucket.ts";

const SETTINGS: FeedSettings = {
  PUBLIC_URL: "https://podcast.example.com/",
  FEED_TITLE: "Buenos días",
  FEED_DESCRIPTION: "Las noticias del día, contadas con calma.",
  FEED_AUTHOR: "Óscar",
  FEED_EMAIL: "owner@example.com",
  FEED_COVER: "feed/cover-v1.jpg",
};

function config(overrides: Partial<FeedSettings> = {}): FeedConfig {
  const result = readFeedConfig({ ...SETTINGS, ...overrides });
  assert.ok(result.ok, JSON.stringify(result));
  return result.config;
}

const EPISODE: FeedEpisode = {
  date: "2026-12-12",
  title: "Maragall grave, Puigdemont vuelve & más",
  description: "**Buenos días** · sábado\n\n## Noticias\n\n- [Una <noticia>](https://a.example/x?a=1&b=2) · RTVE",
  duration_seconds: 421,
  audioBytes: 11128226,
};

test("settings: the trailing slash goes, a complete set is accepted", () => {
  assert.equal(config().baseUrl, "https://podcast.example.com");
  assert.equal(config({ PUBLIC_URL: "https://example.com/podcast/" }).baseUrl, "https://example.com/podcast");
});

test("settings: missing and invalid values are named, never guessed", () => {
  const result = readFeedConfig({ PUBLIC_URL: "http://podcast.example.com", FEED_COVER: "cover.gif", FEED_EXPLICIT: "maybe" });
  assert.ok(!result.ok);
  assert.deepEqual(result.missing, ["FEED_TITLE", "FEED_DESCRIPTION", "FEED_AUTHOR", "FEED_EMAIL"]);
  assert.equal(result.invalid.length, 3);
  assert.match(result.invalid.join("\n"), /PUBLIC_URL/);
  assert.match(result.invalid.join("\n"), /FEED_COVER/);
  assert.match(result.invalid.join("\n"), /FEED_EXPLICIT/);
});

test("settings: blank strings count as missing", () => {
  const result = readFeedConfig({ ...SETTINGS, FEED_EMAIL: "   " });
  assert.ok(!result.ok);
  assert.deepEqual(result.missing, ["FEED_EMAIL"]);
});

test("xml: the five reserved characters are escaped", () => {
  assert.equal(xmlEscape(`a & b < c > d "e" 'f'`), "a &amp; b &lt; c &gt; d &quot;e&quot; &#39;f&#39;");
});

test("notes: Markdown becomes the small HTML subset apps render, and nothing leaks through", () => {
  const html = notesToHtml(EPISODE.description);
  assert.equal(
    html,
    '<p><strong>Buenos días</strong> · sábado</p><p><strong>Noticias</strong></p>' +
      '<ul><li><a href="https://a.example/x?a=1&amp;b=2">Una &lt;noticia&gt;</a> · RTVE</li></ul>',
  );
  assert.equal(notesToHtml("<script>alert(1)</script>"), "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>");
  assert.equal(notesToHtml("[x](javascript:alert(1))"), "<p>[x](javascript:alert(1))</p>");
});

test("feed: a complete channel and item with what Spotify requires", () => {
  const xml = buildFeed(config(), [EPISODE]);
  for (const expected of [
    "<title>Buenos días</title>",
    "<itunes:author>Óscar</itunes:author>",
    "<itunes:email>owner@example.com</itunes:email>",
    '<itunes:image href="https://podcast.example.com/feed/cover-v1.jpg"/>',
    '<atom:link href="https://podcast.example.com/feed.xml" rel="self" type="application/rss+xml"/>',
    "<language>es-ES</language>",
    "<title>Maragall grave, Puigdemont vuelve &amp; más</title>",
    '<guid isPermaLink="false">episode-2026-12-12</guid>',
    "<pubDate>Sat, 12 Dec 2026 00:00:00 GMT</pubDate>",
    '<enclosure url="https://podcast.example.com/episodes/2026-12-12/episode.mp3" length="11128226" type="audio/mpeg"/>',
    "<itunes:duration>421</itunes:duration>",
    "<itunes:explicit>false</itunes:explicit>",
  ]) {
    assert.ok(xml.includes(expected), `missing: ${expected}`);
  }
});

test("feed: a moved episode keeps its original guid and publication time", () => {
  const moved: FeedEpisode = {
    ...EPISODE,
    date: "2026-12-15",
    guid: "323446a3-eec5-411f-9d6f-3eb2d331425e",
    published: "2026-12-15T08:36:42.000Z",
  };
  const xml = buildFeed(config(), [moved, EPISODE]);
  assert.ok(xml.includes('<guid isPermaLink="false">323446a3-eec5-411f-9d6f-3eb2d331425e</guid>'));
  assert.ok(xml.includes("<pubDate>Tue, 15 Dec 2026 08:36:42 GMT</pubDate>"));
  assert.ok(xml.includes("<lastBuildDate>Tue, 15 Dec 2026 08:36:42 GMT</lastBuildDate>"));
  // an episode without them keeps the stable guid and midnight UTC it always had
  assert.ok(xml.includes('<guid isPermaLink="false">episode-2026-12-12</guid>'));
  assert.ok(xml.includes("<pubDate>Sat, 12 Dec 2026 00:00:00 GMT</pubDate>"));
});

test("feed: a hostile guid is escaped", () => {
  const xml = buildFeed(config(), [{ ...EPISODE, guid: "a&b<c>" }]);
  assert.ok(xml.includes('<guid isPermaLink="false">a&amp;b&lt;c&gt;</guid>'));
});

test("feed: the site link and the sub-category follow the settings", () => {
  const plain = buildFeed(config(), [EPISODE]);
  assert.ok(plain.includes("<link>https://podcast.example.com</link>"));
  assert.ok(plain.includes('<itunes:category text="News"/>'));
  const full = buildFeed(
    config({ FEED_LINK: "https://example.com/", FEED_SUBCATEGORY: "Daily News" }),
    [EPISODE],
  );
  assert.ok(full.includes("<link>https://example.com/</link>"));
  assert.ok(full.includes('<itunes:category text="News"><itunes:category text="Daily News"/></itunes:category>'));
  const bad = readFeedConfig({ ...SETTINGS, FEED_LINK: "javascript:alert(1)" });
  assert.ok(!bad.ok);
  assert.match(bad.invalid.join("\n"), /FEED_LINK/);
});

test("feed: an episode without a known duration omits the tag instead of inventing one", () => {
  const xml = buildFeed(config(), [{ ...EPISODE, duration_seconds: null }]);
  assert.ok(!xml.includes("itunes:duration"));
});

test("feed: a CDATA terminator in the notes is neutralised twice over", () => {
  // notesToHtml escapes the `>`, so the terminator never reaches the CDATA section...
  const xml = buildFeed(config(), [{ ...EPISODE, description: "fin ]]> del CDATA" }]);
  assert.ok(xml.includes("fin ]]&gt; del CDATA"));
  // ...and cdata() would still split one if it ever did.
  assert.equal(cdata("a ]]> b"), "<![CDATA[a ]]]]><![CDATA[> b]]>");
});

test("feed: the whole document is well-formed XML (xmllint)", (t) => {
  const probe = spawnSync("xmllint", ["--version"]);
  if (probe.error) return t.skip("xmllint is not installed");
  const hostile = { ...EPISODE, title: `Título <b> & "comillas" 'simples'`, description: `]]> <script> & ${EPISODE.description}` };
  const xml = buildFeed(config(), [hostile, { ...EPISODE, date: "2026-12-11", duration_seconds: null }]);
  const result = spawnSync("xmllint", ["--noout", "-"], { input: xml, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("feed: no episodes is still a valid channel", () => {
  const xml = buildFeed(config(), []);
  assert.ok(xml.includes("</channel>"));
  assert.ok(!xml.includes("<item>"));
  assert.ok(!xml.includes("lastBuildDate"));
});

test("feed: an invalid date is refused instead of emitting a bogus pubDate", () => {
  assert.throws(() => buildFeed(config(), [{ ...EPISODE, date: "yesterday" }]), /invalid date/);
});

test("meta: a malformed or mismatched episode.json is rejected", () => {
  const ok = { date: "2026-12-12", title: " Hola ", description: "d", duration_seconds: 10.4 };
  assert.deepEqual(parseEpisodeMeta(ok, "2026-12-12"), { date: "2026-12-12", title: "Hola", description: "d", duration_seconds: 10 });
  assert.equal(parseEpisodeMeta({ ...ok, date: "2026-12-11" }, "2026-12-12"), null);
  assert.equal(parseEpisodeMeta({ ...ok, title: "  " }, "2026-12-12"), null);
  assert.equal(parseEpisodeMeta(null, "2026-12-12"), null);
  assert.equal(parseEpisodeMeta({ ...ok, duration_seconds: -3 }, "2026-12-12")?.duration_seconds, null);
});

test("meta: guid and published are optional, and ignored when unusable", () => {
  const base = { date: "2026-12-12", title: "Hola", description: "", duration_seconds: 10 };
  assert.deepEqual(parseEpisodeMeta(base, "2026-12-12"), base);
  const moved = parseEpisodeMeta({ ...base, guid: " abc ", published: "2026-12-12T08:00:00+01:00" }, "2026-12-12");
  assert.equal(moved?.guid, "abc");
  assert.equal(moved?.published, "2026-12-12T07:00:00.000Z");
  const junk = parseEpisodeMeta({ ...base, guid: "  ", published: "not a date" }, "2026-12-12");
  assert.equal(junk?.guid, undefined);
  assert.equal(junk?.published, undefined);
  assert.equal(parseEpisodeMeta({ ...base, guid: 7, published: 7 }, "2026-12-12")?.guid, undefined);
});

function meta(date: string, title: string): string {
  return JSON.stringify({ date, title, description: "", duration_seconds: 60 });
}

test("episodes: newest first, and only those with audio AND metadata", async () => {
  const bucket = new FakeBucket({
    "episodes/2026-12-10/episode.mp3": "aaa",
    "episodes/2026-12-10/episode.json": meta("2026-12-10", "Diez"),
    "episodes/2026-12-12/episode.mp3": "bbbbb",
    "episodes/2026-12-12/episode.json": meta("2026-12-12", "Doce"),
    // audio uploaded, metadata not yet: the Workflow is mid-store
    "episodes/2026-12-13/episode.mp3": "ccc",
    // metadata without audio
    "episodes/2026-12-14/episode.json": meta("2026-12-14", "Catorce"),
    // an old episode from before the feed existed
    "episodes/2026-11-20/episode.mp3": "ddd",
    "episodes/2026-11-20/run.json": "{}",
    "feed/cover-v1.jpg": "img",
  });
  const episodes = await loadEpisodes(bucket as unknown as R2Bucket);
  assert.deepEqual(episodes.map((e) => [e.date, e.audioBytes]), [["2026-12-12", 5], ["2026-12-10", 3]]);
});

test("episodes: one corrupt episode.json does not take the feed down", async () => {
  const bucket = new FakeBucket({
    "episodes/2026-12-11/episode.mp3": "aaa",
    "episodes/2026-12-11/episode.json": "{ not json",
    "episodes/2026-12-12/episode.mp3": "bbb",
    "episodes/2026-12-12/episode.json": meta("2026-12-12", "Doce"),
  });
  const warn = console.warn;
  console.warn = () => {};
  try {
    const episodes = await loadEpisodes(bucket as unknown as R2Bucket);
    assert.deepEqual(episodes.map((e) => e.date), ["2026-12-12"]);
  } finally {
    console.warn = warn;
  }
});

test("episodes: listing follows the cursor past the first page", async () => {
  const objects: Record<string, string> = {};
  for (let day = 1; day <= 25; day++) {
    const date = `2026-11-${String(day).padStart(2, "0")}`;
    objects[`episodes/${date}/episode.mp3`] = "x";
    objects[`episodes/${date}/episode.json`] = meta(date, `Día ${day}`);
  }
  const episodes = await loadEpisodes(new FakeBucket(objects, 7) as unknown as R2Bucket);
  assert.equal(episodes.length, 25);
  assert.equal(episodes[0]!.date, "2026-11-25");
});
