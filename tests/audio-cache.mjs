import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Miniflare } from "miniflare";

const storage = await mkdtemp(join(tmpdir(), "voice-cache-"));
execFileSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "deploy", "--dry-run", "--outdir", join(storage, "bundle")], { stdio: "pipe" });
let calls = 0;
let mixCalls = 0;
let fail = false;
let lastTtsText = "";
let mf;
let streamCalls = 0;
let finishStream;
let streamedInput;
const bindings = {
  VOICE_STREAM_TOKEN: "test-stream",
  TTS_PROVIDER: "elevenlabs", ELEVENLABS_API_KEY: "test-key",
  ELEVENLABS_VOICE_ID: "test-voice", ELEVENLABS_MODEL_ID: "eleven_v4",
  VOICE_SFX_URL: "https://mixer.test/mix", VOICE_SFX_TOKEN: "test-mixer-token",
};
const audio = Buffer.alloc(160000, 7).toString("base64");
const mixedAudio = Buffer.alloc(170000, 9);
const options = {
  modules: true, scriptPath: join(storage, "bundle", "index.js"),
  compatibilityDate: "2025-04-01", compatibilityFlags: ["nodejs_compat"],
  durableObjects: { VOICE_AUDIO_CACHE: { className: "VoiceAudioCache", useSQLite: true } },
  durableObjectsPersist: storage, bindings,
  outboundService: async (request) => {
    if (request.url.endsWith("/stream?output_format=ulaw_8000")) {
      streamCalls++;
      assert.equal(request.headers.get("xi-api-key"), "test-key");
      streamedInput = await request.json();
      if (fail) return new Response("private upstream details", { status: 429 });
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(160).fill(7));
          finishStream = () => {
            controller.enqueue(new Uint8Array(160).fill(9));
            controller.close();
          };
        },
      }));
    }
    if (request.url === bindings.VOICE_SFX_URL) {
      mixCalls++;
      assert.equal(request.headers.get("Authorization"), "Bearer test-mixer-token");
      const form = await request.formData();
      assert.equal(form.get("tag"), "[low, close | sfx=body_wet]");
      assert.ok(form.get("voice") instanceof File);
      return new Response(mixedAudio, { headers: { "Content-Type": "audio/mpeg" } });
    }
    assert.match(request.url, /^https:\/\/api.elevenlabs.io\/v1\/text-to-speech\//);
    calls++;
    lastTtsText = (await request.clone().json()).text;
    await new Promise(resolve => setTimeout(resolve, 30));
    return fail ? new Response("upstream failed", { status: 500 })
      : Response.json({ audio_base64: audio });
  },
};
const get = (text, extra = "", endpoint = "speak") => mf.dispatchFetch(
  `https://voice.test/${endpoint}?text=${encodeURIComponent(text)}${extra}`,
);
try {
  mf = new Miniflare(options);
  const first = await get("Cache me.");
  assert.equal(first.headers.get("X-Voice-Cache"), "MISS");
  assert.equal((await first.arrayBuffer()).byteLength, 160000);
  const second = await get("Cache me.", "", "speak-cached");
  assert.equal(second.headers.get("X-Voice-Cache"), "HIT");
  await second.arrayBuffer();
  assert.equal(calls, 1);

  const concurrent = await Promise.all(Array.from({ length: 6 }, () => mf.dispatchFetch(
    "https://voice.test/speak", { method: "POST", body: JSON.stringify({ text: "Concurrent." }) },
  )));
  for (const response of concurrent) {
    assert.equal(response.status, 200);
    assert.equal((await response.arrayBuffer()).byteLength, 160000);
  }
  assert.equal(calls, 2, "concurrent cold requests generate once");
  assert.ok(concurrent.some(r => r.headers.get("X-Voice-Cache") === "COALESCED"));

  await mf.dispose();
  mf = new Miniflare(options);
  const persisted = await mf.dispatchFetch("https://voice.test/speak", {
    method: "POST", body: JSON.stringify({ text: "Cache me." }),
  });
  assert.equal(persisted.headers.get("X-Voice-Cache"), "HIT");
  assert.equal((await persisted.arrayBuffer()).byteLength, 160000);
  assert.equal(calls, 2, "restart with empty edge cache reuses persistent audio");

  for (const extra of ["&style=soft", "&raw_tags=true"]) {
    const changed = await get("Cache me.", extra);
    await changed.arrayBuffer();
  }
  assert.equal(calls, 4, "style and raw tag changes use distinct recipes");

  const mixed = await get("[low, close | sfx=body_wet] Stay still.");
  assert.equal(mixed.status, 200);
  assert.equal((await mixed.arrayBuffer()).byteLength, mixedAudio.byteLength);
  assert.equal(lastTtsText, "[low, close] Stay still.", "post-processing syntax is not spoken");
  assert.equal(mixCalls, 1);
  const mixedAgain = await get("[low, close | sfx=body_wet] Stay still.");
  await mixedAgain.arrayBuffer();
  assert.equal(mixedAgain.headers.get("X-Voice-Cache"), "HIT");
  assert.equal(mixCalls, 1, "mixed result is cached");
  assert.equal((await get("[low | sfx=unknown] Nope.")).status, 400);
  assert.equal(calls, 5, "invalid sfx directives never synthesize");

  fail = true;
  assert.equal((await get("Retry failure.")).status, 500);
  fail = false;
  assert.equal((await get("Retry failure.")).status, 200);
  assert.equal(calls, 7, "failed synthesis is not cached");
  assert.equal((await get("")).status, 400);
  assert.equal(calls, 7, "invalid input never synthesizes");

  await mf.dispose();
  mf = new Miniflare({ ...options, bindings: { ...bindings, ELEVENLABS_VOICE_ID: "other-voice" } });
  assert.equal((await get("Cache me.")).headers.get("X-Voice-Cache"), "MISS");
  assert.equal(calls, 8, "voice change invalidates cached audio");
  await mf.dispose();
  mf = new Miniflare({ ...options, bindings: { ...bindings, ELEVENLABS_MODEL_ID: "eleven_v4_turbo" } });
  assert.equal((await get("Cache me.")).headers.get("X-Voice-Cache"), "MISS");
  assert.equal(calls, 9, "model change invalidates cached audio");
  await mf.dispose();
  mf = new Miniflare({ ...options, durableObjects: {} });
  assert.equal((await get("Storage unavailable.")).status, 503);
  assert.equal(calls, 9, "missing storage must not fall back to paid TTS");
  const stream = (text, token = "test-stream") => mf.dispatchFetch("https://voice.test/speak/stream", {
    method: "POST", headers: { Authorization: "Bearer " + token },
    body: JSON.stringify({ text, style: "soft" }),
  });
  assert.equal((await get("hello", "", "speak/stream")).status, 405);
  assert.equal((await stream("hello", "wrong")).status, 401);
  assert.equal((await stream("   ")).status, 400);
  assert.equal((await stream("[low, close | sfx=body_wet] hello")).status, 400);
  assert.equal(streamCalls, 0);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; finishStream?.(); }, 5000);
  const phone = await stream("Hello.");
  assert.equal(phone.status, 200);
  assert.match(phone.headers.get("content-type"), /x-mulaw;rate=8000/);
  assert.match(phone.headers.get("cache-control"), /no-store/);
  const reader = phone.body.getReader();
  const firstChunk = await reader.read();
  clearTimeout(timer);
  assert.equal(timedOut, false, "first audio must arrive before the upstream closes");
  assert.deepEqual(Buffer.from(firstChunk.value), Buffer.alloc(160, 7));
  assert.equal(streamedInput.text, "[whispers] Hello.");
  assert.equal(streamedInput.model_id, "eleven_v4");
  finishStream();
  assert.deepEqual(Buffer.from((await reader.read()).value), Buffer.alloc(160, 9));
  assert.equal((await reader.read()).done, true);
  fail = true;
  const limited = await stream("Hello.");
  assert.equal(limited.status, 429);
  assert.doesNotMatch(await limited.text(), /private upstream/);
  assert.equal(streamCalls, 2);
  assert.equal(calls, 9);
  console.log("Phone streaming checks passed without cache storage.");
  console.log("Audio cache integration checks passed (mocked TTS; no credits used).");
} finally {
  await mf?.dispose();
  await rm(storage, { recursive: true, force: true });
}
