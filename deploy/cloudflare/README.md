# Deploying to Cloudflare

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/oscarcpozas/ai-daily-podcast)

One Worker, one container, one bucket. The Cron Trigger starts a Workflow every weekday morning, the
Workflow drives the pipeline stage by stage inside the container, and the episode lands in R2.

## The pieces

| Piece | What it does here | Why it is the right primitive |
| --- | --- | --- |
| **Cron Trigger** (`0 6 * * mon-fri`) | Starts the day's episode, Monday to Friday, 06:00 UTC | A schedule is a schedule; no scheduler to keep alive |
| **Workflows** (`EpisodeWorkflow`) | One durable step per stage, with retries and a timeout each | A failed `voice` step retries that step only, and the run survives a Worker redeploy |
| **Container** (`PodcastContainer`) | Runs this repository as-is: Python, the OpenAI/MCP clients, `ffmpeg` for pydub | Python Workers run on Pyodide: no `ffmpeg`, and `httpx`-based SDKs need raw sockets |
| **Durable Object** | Owns the container instance, starts it with the run's env | One warm instance per episode keeps the stage checkpoints on disk |
| **R2** (`EPISODES`) | `episodes/<date>/{episode.mp3,episode.md,episode.json,script.txt,run.json}` and `feed/<cover>` | Storage with no egress bill, which is what a podcast feed needs |
| **Worker** (`fetch`) | `/health`, `/run?date=…`, `/episodes`, `/episodes/<key>` on the workers.dev hostname; `/feed.xml`, the audio and the cover on the public subdomain | Manual runs without waiting for the cron, and the feed Spotify reads |
| **Secrets** | `AIXY_API_KEY`, `AIXY_MCP_TOKEN` | The container only receives what the Durable Object passes to `start()` |

No D1, no KV, no Queues: the pipeline's own JSON checkpoints and R2 cover state, and adding
bindings would only make the one-click deploy harder to reproduce.

## Deploy it

### One click

Press the button above. Cloudflare clones the repository into your account, provisions the R2
bucket, builds the image and deploys. Then add the two secrets in the dashboard
(**Worker → Settings → Variables and Secrets**):

- `AIXY_API_KEY` — from your Aixy project
- `AIXY_MCP_TOKEN` — from your Aixy project's MCP endpoint

### From a laptop

The deployment is described in `cloudflare.config.ts` and driven with the
[Cloudflare CLI `cf`](https://developers.cloudflare.com/cf/). Docker must be running: it builds the
image.

```bash
npm install
npx cf auth login
npm run deploy
```

On the first deploy, pass the two secrets with it: put `AIXY_API_KEY` and `AIXY_MCP_TOKEN` in
`.dev.vars` (ignored by Git) and run `npm run deploy -- --secrets-file .dev.vars`. Later deploys keep
them. To change one, `npx cf workers secrets update <name> --worker ai-daily-podcast`.

Then trigger an episode (with a custom domain attached, `workersDev` is off and only the cron
starts one):

```bash
curl "https://ai-daily-podcast.<your-subdomain>.workers.dev/run?date=$(date -u +%F)"
npx cf workflows instances get episode-$(date -u +%F) --workflow-name episode-workflow
```

The first deploy needs a few minutes before the container answers: the image is being provisioned.

## Publish to Spotify (RSS feed)

Spotify has no API to upload an episode. It ingests a show from an RSS feed you host, and then
picks up each new episode by itself. The Worker serves that feed from R2, so after the one-time
setup below an episode reaches Spotify without anyone touching the MP3.

### What the public subdomain serves

Only `/feed.xml`, `/episodes/<date>/episode.mp3` and `/feed/<cover>`, with `HEAD` and byte ranges
(Apple and Spotify probe the audio that way; a server that ignores `Range` is reported as "can't
download episodes"). `/run` starts a billed episode and `/episodes` lists every artifact including
`run.json`, so on that hostname they answer 404; they stay on the workers.dev hostname.
While `PUBLIC_URL` is empty nothing is locked down and nothing is public.

### One-time setup

1. **A subdomain on a zone in your Cloudflare account**, e.g. `podcast.example.com`. Pick it once:
   Spotify stores the audio URLs built from it.
2. **The cover**: a square JPEG or PNG, 1400–3000 px, RGB. Upload it under `feed/` with a versioned
   name (apps cache by filename; bump the number when you change it):

   ```bash
   npx cf r2 objects put feed/cover-v1.jpg --bucket-name ai-daily-podcast-episodes \
     --file cover.jpg --content-type image/jpeg
   ```

3. **Fill the text bindings in `cloudflare.config.ts`**: `PUBLIC_URL` (`https://podcast.example.com`),
   `FEED_TITLE`, `FEED_DESCRIPTION`, `FEED_AUTHOR`, `FEED_EMAIL`, `FEED_COVER`
   (`feed/cover-v1.jpg`). `FEED_EMAIL` is public in the feed: Spotify mails its ownership code
   there, so use an inbox you can read. These texts are what listeners see, so write them as show
   copy, not as production notes.
4. **Attach the hostname**: set `domains` in `cloudflare.config.ts` to the same host as
   `PUBLIC_URL`, then `npm run deploy`. Cloudflare creates the DNS record and the certificate.
5. **Check the feed** before submitting it. Until the settings are complete, `/feed.xml` answers
   503 and names what is missing, or that the cover is not in R2.

   ```bash
   curl -s https://podcast.example.com/feed.xml | xmllint --noout - && echo ok
   curl -sI https://podcast.example.com/episodes/<date>/episode.mp3   # 200, Accept-Ranges: bytes
   ```

6. **Claim it in Spotify** (the only manual step, once): [creators.spotify.com](https://creators.spotify.com)
   → add a show you already host → paste `https://podcast.example.com/feed.xml` → enter the code
   sent to `FEED_EMAIL`.

### Moving a show that already exists

A show already published (for instance hosted by Spotify for Creators) must not be claimed again
with a new feed: that creates a second show and the listeners stay on the old one. Move it instead:

1. For each existing episode, upload `episodes/<date>/episode.mp3` and then, last,
   `episodes/<date>/episode.json` to R2. Besides the usual fields, `episode.json` carries the
   episode's old `guid` and its original publication instant:

   ```json
   {"date": "2026-12-15", "title": "…", "description": "…", "duration_seconds": 503,
    "guid": "323446a3-eec5-411f-9d6f-3eb2d331425e", "published": "2026-12-15T08:36:42.000Z"}
   ```

   Apps identify an episode by its `guid`; without it every back-catalogue episode would show up
   again as new. Episodes the pipeline publishes later carry neither field and get
   `episode-<date>` and midnight UTC.
2. Compare the new feed with the old one: same number of items, same `guid`s, same titles.
3. In Spotify for Creators → Settings → **Redirect your podcast**, paste the new feed URL. It is a
   301 that can take up to 7 days; keep the old account until it finishes. Episodes published on
   the old host after step 1 are not in the new feed, so copy those over before redirecting.

`FEED_LINK` (the show's website) and `FEED_SUBCATEGORY` (e.g. `Daily News` under `News`) keep the
channel identical to the old feed.

After that, every Workflow run stores `episode.mp3` and, last, `episode.json`; the next fetch of the
feed (cached for 5 minutes) includes the episode. How long Spotify takes to show it is up to
Spotify's polling.

### Things to know

- The episode title is always `Hoy es <weekday> <day> de <month>` (e.g. `Hoy es Miércoles 16 de
  Diciembre`), built from the date like every episode before it; the model's own title is
  discarded. The notes come from the remote skill's publish template, and the duration from
  `ffprobe` on the mastered audio. A duration that cannot be read
  is left out of the feed rather than guessed.
- `guid` is `episode-<date>` and never changes. Rerunning a day with `--fresh` replaces the audio
  under the same `guid`, which Spotify does not re-download for episodes it already has.
- Rename the host or the cover and every stored URL changes: do it before submitting, not after.
- Tests: `npm test` (feed rendering, ranges, hostname routing) and `npm run typecheck`.

## Make it your own podcast

Everything that makes it *this* show is configuration, not code:

- **`sources.toml`** — the sites to read, with an optional `link_pattern` regex. Add yours
  (a newspaper, a subreddit mirror, a blog index, a company newsroom) and the researcher adapts:
  it discovers the web connector through Aixy and reads what it finds.
- **Aixy → Agents → Skills** — edit and publish `daily-podcast-production`: the root guidance,
  model-stage references, `show.json` and the show-notes template. MCP reads the package but never
  writes it. There is no local prompt-template directory or fallback.
- **Text bindings in `cloudflare.config.ts`** — `PODCAST_SKILL`, optional `PODCAST_NAME` override, `AIXY_MODEL`, optional
  `AIXY_MAX_TOKENS` (a floor for every request's completion budget), optional `AIXY_API_KEY_ID` (non-secret ID of `AIXY_API_KEY` to merge MCP calls into its session when both credentials belong to the same user), `AIXY_WEB_PROVIDER`, `AIXY_TTS_PROVIDER`, `CONTAINER_INSTANCE`, and the cron expression.
- **Aixy side** — the routing model's targets, the connected web connector and the TTS connector.
  The pipeline names capabilities, never providers. The show name comes from the remote
  `references/show.json` unless `PODCAST_NAME` is explicitly set.

## What it costs

- **Containers** — billed per vCPU-second, GiB-second and disk. `basic` (¼ vCPU, 1 GiB) runs a
  full episode in a handful of minutes, well inside the Workers Paid monthly allowance; raise
  `CONTAINER_INSTANCE` to `standard-1` if pydub ever runs out of memory on a long episode.
- **R2** — a few MB per episode, and downloads are free.
- **Aixy** — the real cost of the show: model tokens plus ElevenLabs characters, all inside the
  gateway's session and cost reports.

## Known limits

- The container's disk is per-instance. If an instance is evicted mid-run the next stage restarts
  from an empty workspace and redoes the earlier stages (the `voice` step's checkpoints are the
  ones that would cost credits). Keeping checkpoints in R2 is the follow-up.
- One container instance, one episode at a time: triggered by design, since ElevenLabs bills per
  character.
- The feed lists only episodes that have both `episode.mp3` and `episode.json`. Episodes stored
  before the feed existed have no `episode.json` and stay out of it; rerunning `publish` for that
  day writes one (offline, no credits) and the next Workflow run uploads it.