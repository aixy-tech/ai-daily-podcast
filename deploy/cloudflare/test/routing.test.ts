import assert from "node:assert/strict";
import { test } from "node:test";

import worker from "../src/index.ts";
import type { Env } from "../src/index.ts";
import { publicHost } from "../src/public.ts";
import { FakeBucket } from "./fake-bucket.ts";

const PUBLIC = "https://podcast.example.com";
const OPERATOR = "https://ai-daily-podcast.someone.workers.dev";

function setup() {
  const started: string[] = [];
  const env = {
    PUBLIC_URL: PUBLIC,
    EPISODES: new FakeBucket({
      "episodes/2026-12-12/episode.mp3": "audio",
      "episodes/2026-12-12/run.json": "{}",
    }),
    EPISODE_WORKFLOW: {
      create: async ({ id }: { id: string }) => {
        started.push(id);
        return { id };
      },
    },
  } as unknown as Env;
  const ctx = { waitUntil() {} } as unknown as ExecutionContext;
  const call = (url: string, init?: RequestInit) => worker.fetch(new Request(url, init), env, ctx);
  return { call, started };
}

test("the public hostname cannot start a billed episode", async () => {
  const { call, started } = setup();
  for (const method of ["GET", "POST"]) {
    assert.equal((await call(`${PUBLIC}/run?date=2026-12-13`, { method })).status, 404);
  }
  assert.deepEqual(started, []);
});

test("the public hostname does not list or expose the other artifacts", async () => {
  const { call } = setup();
  for (const path of ["/episodes", "/episodes/2026-12-12/run.json", "/health", "/"]) {
    assert.equal((await call(`${PUBLIC}${path}`)).status, 404, path);
  }
});

test("the public hostname serves the audio", async () => {
  const { call } = setup();
  const response = await call(`${PUBLIC}/episodes/2026-12-12/episode.mp3`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("accept-ranges"), "bytes");
});

test("every other hostname keeps the operator endpoints", async () => {
  const { call, started } = setup();
  assert.equal((await call(`${OPERATOR}/health`)).status, 200);
  assert.equal((await call(`${OPERATOR}/run?date=2026-12-13`)).status, 202);
  assert.deepEqual(started, ["episode-2026-12-13"]);
  assert.equal((await call(`${OPERATOR}/episodes`)).status, 200);
  assert.equal((await call(`${OPERATOR}/episodes/2026-12-12/run.json`)).status, 200);
});

test("without PUBLIC_URL there is no public hostname: nothing is locked down by accident", () => {
  assert.equal(publicHost({}), null);
  assert.equal(publicHost({ PUBLIC_URL: "" }), null);
  assert.equal(publicHost({ PUBLIC_URL: "not a url" }), null);
  assert.equal(publicHost({ PUBLIC_URL: "https://podcast.example.com/x" }), "podcast.example.com");
});
