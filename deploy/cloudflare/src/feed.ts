/**
 * The podcast RSS feed, built from the episodes the Workflow stored in R2.
 *
 * Everything here is a plain function over plain data: it imports nothing from the Workers
 * runtime, so `npm test` exercises it under Node. Spotify (and Apple) ingest the show from this
 * feed, which is why the episode is only listed once its audio *and* its `episode.json` exist.
 */

/** The non-secret settings that describe the show. They live in text bindings in cloudflare.config.ts. */
export interface FeedSettings {
  /** Public https origin of the feed and the audio, e.g. https://podcast.example.com. */
  PUBLIC_URL?: string;
  FEED_TITLE?: string;
  FEED_DESCRIPTION?: string;
  FEED_AUTHOR?: string;
  /** Spotify mails its ownership code here, and the feed publishes it. */
  FEED_EMAIL?: string;
  /** R2 key of the square cover, under `feed/` (e.g. feed/cover-v1.jpg). */
  FEED_COVER?: string;
  FEED_LANGUAGE?: string;
  FEED_CATEGORY?: string;
  /** Apple's second-level category under FEED_CATEGORY, e.g. "Daily News". Optional. */
  FEED_SUBCATEGORY?: string;
  FEED_EXPLICIT?: string;
  /** The show's website, for the channel `<link>`. Defaults to PUBLIC_URL. */
  FEED_LINK?: string;
}

export interface FeedConfig {
  baseUrl: string;
  title: string;
  description: string;
  author: string;
  email: string;
  coverKey: string;
  language: string;
  category: string;
  subcategory: string;
  link: string;
  explicit: boolean;
}

export type FeedConfigResult =
  | { ok: true; config: FeedConfig }
  | { ok: false; missing: string[]; invalid: string[] };

/** What `publish` writes next to the audio (`episode.json`). */
export interface EpisodeMeta {
  date: string;
  title: string;
  /** The show notes the remote skill rendered, as Markdown. */
  description: string;
  duration_seconds: number | null;
  /**
   * Only for episodes moved from another host: the `guid` they had there. Podcast apps identify
   * an episode by its guid, so changing it would list the whole back catalogue a second time.
   */
  guid?: string;
  /** Only for moved episodes: the original publication instant (ISO 8601). */
  published?: string;
}

export interface FeedEpisode extends EpisodeMeta {
  audioBytes: number;
}

const REQUIRED = [
  "PUBLIC_URL",
  "FEED_TITLE",
  "FEED_DESCRIPTION",
  "FEED_AUTHOR",
  "FEED_EMAIL",
  "FEED_COVER",
] as const satisfies readonly (keyof FeedSettings)[];

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const COVER_KEY = /^feed\/[A-Za-z0-9._-]+\.(?:jpe?g|png)$/i;
const EPISODE_KEY = /^episodes\/(\d{4}-\d{2}-\d{2})\/(episode\.mp3|episode\.json)$/;
const READ_BATCH = 10;

/** A feed Spotify cannot claim is worse than no feed, so incomplete settings are reported, not guessed. */
export function readFeedConfig(env: FeedSettings): FeedConfigResult {
  const missing = REQUIRED.filter((name) => !env[name]?.trim());
  const invalid: string[] = [];

  let baseUrl = "";
  const publicUrl = env.PUBLIC_URL?.trim();
  if (publicUrl) {
    try {
      const parsed = new URL(publicUrl);
      if (parsed.protocol !== "https:" || parsed.search || parsed.hash) throw new Error("shape");
      baseUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
    } catch {
      invalid.push("PUBLIC_URL (must be an https URL, e.g. https://podcast.example.com)");
    }
  }
  let link = baseUrl;
  const linkSetting = env.FEED_LINK?.trim();
  if (linkSetting) {
    try {
      const parsed = new URL(linkSetting);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("shape");
      link = parsed.href;
    } catch {
      invalid.push("FEED_LINK (an http(s) URL, e.g. https://example.com)");
    }
  }
  const coverKey = env.FEED_COVER?.trim() ?? "";
  if (coverKey && !COVER_KEY.test(coverKey)) {
    invalid.push("FEED_COVER (an R2 key like feed/cover-v1.jpg, .jpg or .png)");
  }
  const explicit = (env.FEED_EXPLICIT ?? "false").trim().toLowerCase();
  if (explicit !== "true" && explicit !== "false") invalid.push("FEED_EXPLICIT (true or false)");

  if (missing.length || invalid.length) return { ok: false, missing, invalid };
  return {
    ok: true,
    config: {
      baseUrl,
      title: env.FEED_TITLE!.trim(),
      description: env.FEED_DESCRIPTION!.trim(),
      author: env.FEED_AUTHOR!.trim(),
      email: env.FEED_EMAIL!.trim(),
      coverKey,
      language: env.FEED_LANGUAGE?.trim() || "es-ES",
      category: env.FEED_CATEGORY?.trim() || "News",
      subcategory: env.FEED_SUBCATEGORY?.trim() ?? "",
      link,
      explicit: explicit === "true",
    },
  };
}

export function xmlEscape(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    // &#39; rather than &apos;: HTML 4 renderers in podcast apps print "&apos;" literally.
    .replaceAll("'", "&#39;");
}

/** A second line of defence: notesToHtml already escapes `>`, so `]]>` cannot normally get here. */
export function cdata(html: string): string {
  return `<![CDATA[${html.replaceAll("]]>", "]]]]><![CDATA[>")}]]>`;
}

function inline(text: string): string {
  return xmlEscape(text)
    .replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      (_match, label: string, url: string) => `<a href="${url}">${label}</a>`,
    )
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

/**
 * The show notes are Markdown from the remote skill's publish template. Podcast apps want a
 * small HTML subset, so this covers what that template produces (headings, bullets, links, bold)
 * and escapes everything else. Only http(s) links are turned into anchors.
 */
export function notesToHtml(markdown: string): string {
  const blocks: string[] = [];
  let items: string[] = [];
  let lines: string[] = [];
  const flush = () => {
    if (items.length) blocks.push(`<ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul>`);
    if (lines.length) blocks.push(`<p>${lines.join("<br>")}</p>`);
    items = [];
    lines = [];
  };
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^([-*_])\1{2,}$/.test(line)) {
      flush();
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      blocks.push(`<p><strong>${inline(heading[1]!)}</strong></p>`);
      continue;
    }
    const bullet = /^[-*]\s+(.*)$/.exec(line);
    if (bullet) {
      if (lines.length) flush();
      items.push(inline(bullet[1]!));
      continue;
    }
    if (items.length) flush();
    lines.push(inline(line));
  }
  flush();
  return blocks.join("");
}

/** `episode.json` is written by our own pipeline, but a half-written or old file must not break the whole feed. */
export function parseEpisodeMeta(raw: unknown, expectedDate: string): EpisodeMeta | null {
  if (typeof raw !== "object" || raw === null) return null;
  const meta = raw as Record<string, unknown>;
  if (meta.date !== expectedDate || typeof meta.title !== "string" || !meta.title.trim()) return null;
  const duration = meta.duration_seconds;
  const parsed: EpisodeMeta = {
    date: expectedDate,
    title: meta.title.trim(),
    description: typeof meta.description === "string" ? meta.description : "",
    duration_seconds:
      typeof duration === "number" && Number.isFinite(duration) && duration > 0
        ? Math.round(duration)
        : null,
  };
  if (typeof meta.guid === "string" && meta.guid.trim()) parsed.guid = meta.guid.trim();
  if (typeof meta.published === "string" && !Number.isNaN(Date.parse(meta.published))) {
    parsed.published = new Date(meta.published).toISOString();
  }
  return parsed;
}

/** Episodes newest first. An episode with no audio, or no readable `episode.json`, is left out. */
export async function loadEpisodes(bucket: R2Bucket): Promise<FeedEpisode[]> {
  const audio = new Map<string, number>();
  const metadata: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: "episodes/", cursor });
    for (const object of page.objects) {
      const match = EPISODE_KEY.exec(object.key);
      if (!match) continue;
      if (match[2] === "episode.mp3") {
        if (object.size > 0) audio.set(match[1]!, object.size);
      } else {
        metadata.push(match[1]!);
      }
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  const dates = metadata.filter((date) => audio.has(date)).sort().reverse();
  const episodes: FeedEpisode[] = [];
  for (let from = 0; from < dates.length; from += READ_BATCH) {
    const batch = dates.slice(from, from + READ_BATCH);
    const read = await Promise.all(
      batch.map(async (date): Promise<FeedEpisode | null> => {
        try {
          const object = await bucket.get(`episodes/${date}/episode.json`);
          const meta = object && parseEpisodeMeta(await object.json(), date);
          if (!meta) {
            console.warn(`episodes/${date}/episode.json is missing or malformed: not in the feed`);
            return null;
          }
          return { ...meta, audioBytes: audio.get(date)! };
        } catch (error) {
          console.warn(`episodes/${date}/episode.json is unreadable: not in the feed`, error);
          return null;
        }
      }),
    );
    for (const episode of read) if (episode) episodes.push(episode);
  }
  return episodes;
}

export function audioUrl(config: FeedConfig, date: string): string {
  return `${config.baseUrl}/episodes/${date}/episode.mp3`;
}

function category(config: FeedConfig): string {
  const outer = xmlEscape(config.category);
  return config.subcategory
    ? `<itunes:category text="${outer}"><itunes:category text="${xmlEscape(config.subcategory)}"/></itunes:category>`
    : `<itunes:category text="${outer}"/>`;
}

/** The instant an episode went out: the original one for a moved episode, else midnight UTC of its day. */
function publishedAt(episode: EpisodeMeta): Date {
  return new Date(episode.published ?? `${episode.date}T00:00:00Z`);
}

export function buildFeed(config: FeedConfig, episodes: readonly FeedEpisode[]): string {
  if (episodes.some((episode) => !DATE.test(episode.date))) {
    throw new Error("an episode carries an invalid date");
  }
  const cover = `${config.baseUrl}/${config.coverKey}`;
  const explicit = config.explicit ? "true" : "false";
  const items = episodes.map((episode) => {
    const duration =
      episode.duration_seconds === null
        ? ""
        : `\n      <itunes:duration>${episode.duration_seconds}</itunes:duration>`;
    return `    <item>
      <title>${xmlEscape(episode.title)}</title>
      <description>${cdata(notesToHtml(episode.description))}</description>
      <guid isPermaLink="false">${xmlEscape(episode.guid ?? `episode-${episode.date}`)}</guid>
      <pubDate>${publishedAt(episode).toUTCString()}</pubDate>
      <enclosure url="${xmlEscape(audioUrl(config, episode.date))}" length="${episode.audioBytes}" type="audio/mpeg"/>${duration}
      <itunes:explicit>${explicit}</itunes:explicit>
      <itunes:episodeType>full</itunes:episodeType>
    </item>`;
  });
  const newest = episodes[0];
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${xmlEscape(config.title)}</title>
    <link>${xmlEscape(config.link)}</link>
    <atom:link href="${xmlEscape(`${config.baseUrl}/feed.xml`)}" rel="self" type="application/rss+xml"/>
    <description>${cdata(`<p>${xmlEscape(config.description)}</p>`)}</description>
    <language>${xmlEscape(config.language)}</language>
    ${newest ? `<lastBuildDate>${publishedAt(newest).toUTCString()}</lastBuildDate>` : ""}
    <itunes:author>${xmlEscape(config.author)}</itunes:author>
    <itunes:owner>
      <itunes:name>${xmlEscape(config.author)}</itunes:name>
      <itunes:email>${xmlEscape(config.email)}</itunes:email>
    </itunes:owner>
    <itunes:image href="${xmlEscape(cover)}"/>
    ${category(config)}
    <itunes:explicit>${explicit}</itunes:explicit>
    <itunes:type>episodic</itunes:type>
${items.join("\n")}
  </channel>
</rss>
`;
}
