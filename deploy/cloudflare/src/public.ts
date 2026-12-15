/**
 * What the public subdomain serves: the feed, the episode audio and the cover. Nothing else.
 *
 * The same Worker also owns `/run`, which starts a billed episode, and `/episodes`, which lists
 * every artifact (including run.json). Those stay on the workers.dev hostname: on the public
 * hostname the allow-list below is the whole surface.
 */

import { buildFeed, loadEpisodes, readFeedConfig } from "./feed.ts";
import type { FeedSettings } from "./feed.ts";
import { serveObject } from "./objects.ts";

export interface PublicEnv extends FeedSettings {
  EPISODES: R2Bucket;
}

const FEED_CACHE_SECONDS = 300;
const FEED_CACHE = `public, max-age=${FEED_CACHE_SECONDS}`;
const MEDIA_CACHE = "public, max-age=3600";
const AUDIO_PATH = /^\/episodes\/(\d{4}-\d{2}-\d{2})\/episode\.mp3$/;
const COVER_PATH = /^\/feed\/([A-Za-z0-9._-]+\.(?:jpe?g|png))$/i;

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/** The hostname the feed is published under, or null while PUBLIC_URL is unset or malformed. */
export function publicHost(env: FeedSettings): string | null {
  try {
    return env.PUBLIC_URL?.trim() ? new URL(env.PUBLIC_URL.trim()).host : null;
  } catch {
    return null;
  }
}

async function renderFeed(env: PublicEnv): Promise<Response> {
  const settings = readFeedConfig(env);
  if (!settings.ok) {
    return jsonResponse(
      { error: "the feed is not configured", missing: settings.missing, invalid: settings.invalid },
      503,
    );
  }
  const { config } = settings;
  // Spotify rejects a feed whose cover 404s, so say so here instead of publishing a broken one.
  if (!(await env.EPISODES.head(config.coverKey))) {
    return jsonResponse({ error: "the cover is not in R2", key: config.coverKey }, 503);
  }
  const episodes = await loadEpisodes(env.EPISODES);
  return new Response(buildFeed(config, episodes), {
    headers: { "content-type": "application/rss+xml; charset=utf-8", "cache-control": FEED_CACHE },
  });
}

/** Listing every episode costs one R2 read each, so the rendered feed is cached for a few minutes. */
export async function serveFeed(
  request: Request,
  env: PublicEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("use GET or HEAD", { status: 405, headers: { allow: "GET, HEAD" } });
  }
  const cache = caches.default;
  const key = new Request(`${new URL(request.url).origin}/feed.xml`);
  let response = await cache.match(key);
  if (!response) {
    response = await renderFeed(env);
    if (response.status === 200) ctx.waitUntil(cache.put(key, response.clone()));
  }
  return request.method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}

export async function servePublic(
  request: Request,
  env: PublicEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  const { pathname } = new URL(request.url);

  if (pathname === "/feed.xml") return serveFeed(request, env, ctx);

  const audio = AUDIO_PATH.exec(pathname);
  if (audio) return serveObject(request, env.EPISODES, `episodes/${audio[1]}/episode.mp3`, MEDIA_CACHE);

  const cover = COVER_PATH.exec(pathname);
  if (cover) return serveObject(request, env.EPISODES, `feed/${cover[1]}`, MEDIA_CACHE);

  return jsonResponse({ error: "not found" }, 404);
}
