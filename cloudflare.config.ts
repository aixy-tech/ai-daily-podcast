// Cloudflare deployment of the pipeline. Everything the Deploy to Cloudflare button needs lives
// here so one click can provision the container, the R2 bucket and the Workflow.
// Docs: https://developers.cloudflare.com/containers/ and https://developers.cloudflare.com/cf/
//
// The two secrets (AIXY_API_KEY, AIXY_MCP_TOKEN) are not declared here: they are set after the
// first deploy and every later deploy keeps them.
import { bindings, defineConfig, defineContainer, exports, triggers } from "cf/config";

const container = defineContainer({
  // Renaming it creates a second Container application instead of updating this one.
  name: "ai-daily-podcast-podcastcontainer",
  schedulingPolicy: "durable-object",
  images: {
    base: {
      dockerfile: "./deploy/cloudflare/container/Dockerfile",
      // The image installs this repository, so it builds from the repository root.
      buildContext: ".",
    },
  },
});

export default defineConfig({
  worker: {
    name: "ai-daily-podcast",
    entrypoint: "deploy/cloudflare/src/index.ts",
    compatibilityDate: "2026-11-26",
    observability: {
      logs: { enabled: true, invocationLogs: true },
      traces: { enabled: false },
    },
    // Cloudflare creates the DNS record and the certificate. It must equal the host in PUBLIC_URL.
    domains: ["feed.buenos-dias-podcast.es"],
    // With a custom domain the Worker answers there only. Without one, remove these two lines
    // to get the workers.dev URL.
    workersDev: false,
    previewUrls: false,
    triggers: [
      // One episode per weekday. Cron times are UTC: 06:00 UTC is 07:00 in Madrid in winter,
      // 08:00 in summer. Use day names: Cloudflare numbers the weekdays from 1 = Sunday, so "1-5"
      // would mean Sunday to Thursday.
      triggers.scheduled({ schedule: "0 6 * * mon-fri" }),
    ],
    env: {
      // Optional non-secret ID of AIXY_API_KEY (X-Aixy-API-Key-ID), so MCP calls join the model
      // session instead of forming a separate tool-only one; must belong to AIXY_MCP_TOKEN's user.
      AIXY_API_KEY_ID: bindings.text(""),
      // The routing model that serves every stage. Its targets decide whether a run can finish:
      // see "Routing model targets" in the README before pointing it at a reasoning model.
      AIXY_MODEL: bindings.text("aixy/podcast-agent"),
      // The remote skill owns the show name; PODCAST_NAME is only an explicit override.
      PODCAST_SKILL: bindings.text("daily-podcast-production"),
      CONTAINER_INSTANCE: bindings.text("basic"),
      // Both empty: Aixy's discovery picks the connected provider that serves each capability.
      AIXY_WEB_PROVIDER: bindings.text(""),
      AIXY_TTS_PROVIDER: bindings.text(""),
      // The host's voice, co-host voice (two-voice conversation), and the speech model,
      // forwarded to the container. Empty lets the pipeline pick voices itself.
      SPEECH_VOICE_ID: bindings.text("HfvB83WfJmz9muzlBPPN"),
      SPEECH_COHOST_VOICE_ID: bindings.text("cJ9DlPzdKzPVRkzaS9eY"),
      SPEECH_MODEL: bindings.text("eleven_v4"),

      // The podcast feed (see deploy/cloudflare/README.md → "Publish to Spotify"). While any of
      // the required values is empty, /feed.xml answers 503 and names what is missing.
      // https origin of the subdomain that serves the feed and the audio. The audio URLs Spotify
      // stores are built from it, so pick it once and keep it.
      PUBLIC_URL: bindings.text("https://feed.buenos-dias-podcast.es"),
      FEED_TITLE: bindings.text("Buenos días"),
      FEED_DESCRIPTION: bindings.text(
        "De Lunes a Viernes podrás escuchar el repaso diario a las noticias destacadas de cultura, política, ciencia, tecnología y deportes.\nLos episodios son generados de forma completamente autónoma sin intervención humana.",
      ),
      FEED_AUTHOR: bindings.text("Aixy: The enterprise AI gateway"),
      // Public in the feed: Spotify mails its ownership code to this address.
      FEED_EMAIL: bindings.text("oscarcpozas@gmail.com"),
      // R2 key of a square 1400–3000 px JPEG/PNG, uploaded under feed/ (version the name:
      // cover-v1.jpg).
      FEED_COVER: bindings.text("feed/cover-v1.jpg"),
      // The show's website (the channel <link>); defaults to PUBLIC_URL.
      FEED_LINK: bindings.text("https://buenos-dias-podcast.es"),
      FEED_LANGUAGE: bindings.text("es-ES"),
      FEED_CATEGORY: bindings.text("News"),
      FEED_SUBCATEGORY: bindings.text("Daily News"),
      FEED_EXPLICIT: bindings.text("false"),

      EPISODES: bindings.r2({ name: "ai-daily-podcast-episodes" }),
      PODCAST_CONTAINER: bindings.durableObject({
        worker: "ai-daily-podcast",
        exportName: "PodcastContainer",
      }),
      EPISODE_WORKFLOW: bindings.workflow({
        name: "episode-workflow",
        worker: "ai-daily-podcast",
        exportName: "EpisodeWorkflow",
      }),
    },
    exports: {
      PodcastContainer: exports.durableObject({ storage: "sqlite", container }),
      EpisodeWorkflow: exports.workflow({ name: "episode-workflow" }),
    },
  },
  containers: [container],
});
