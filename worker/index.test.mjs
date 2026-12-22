import {afterEach, test} from "node:test";
import assert from "node:assert/strict";
import worker from "./index.mjs";

const originalFetch = globalThis.fetch;
const env = {
  ALLOWED_ORIGIN: "https://chriskaru17-beep.github.io",
  GEMINI_API_KEY: "test-key",
  AI_RATE_LIMIT: {limit: async () => ({success: true})}
};

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function makeRequest(path, {method = "GET", origin = env.ALLOWED_ORIGIN, body, ip = "203.0.113.1"} = {}) {
  const headers = new Headers({Origin: origin});
  if (ip) headers.set("CF-Connecting-IP", ip);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  return new Request(`https://worker.example${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

test("health reports whether Gemini is configured", async () => {
  globalThis.fetch = async () => Response.json({models: [
    {name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"]}
  ]});
  const response = await worker.fetch(makeRequest("/health"), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), env.ALLOWED_ORIGIN);
  assert.deepEqual(await response.json(), {ok: true, model: "gemini-2.5-flash"});
});

test("health can be checked without an Origin header", async () => {
  globalThis.fetch = async () => Response.json({models: [
    {name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"]}
  ]});
  const request = new Request("https://worker.example/health");
  const response = await worker.fetch(request, env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {ok: true, model: "gemini-2.5-flash"});
});

test("health fails if Gemini rejects model discovery", async () => {
  globalThis.fetch = async () => new Response(null, {status: 403});
  const response = await worker.fetch(makeRequest("/health"), env);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: "Gemini model discovery returned HTTP 403"
  });
});

test("rejects requests from an unapproved origin", async () => {
  const response = await worker.fetch(makeRequest("/api/generate", {
    method: "POST",
    origin: "https://attacker.example",
    body: {prompt: "hello"}
  }), env);
  assert.equal(response.status, 403);
});

test("valid prompt is proxied to Gemini and returns generated text", async () => {
  const outboundRequests = [];
  globalThis.fetch = async (url, options) => {
    outboundRequests.push({url: String(url), options});
    if (String(url).includes("/v1beta/models?")) {
      return Response.json({models: [
        {name: "models/gemini-2.0-flash", supportedGenerationMethods: ["generateContent"]},
        {name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"]},
        {name: "models/gemini-3-flash-preview", supportedGenerationMethods: ["generateContent"]}
      ]});
    }
    return Response.json({candidates: [{content: {parts: [{text: "Hello from Gemini"}]}}]});
  };

  const response = await worker.fetch(makeRequest("/api/generate", {
    method: "POST",
    body: {prompt: "Explain photosynthesis"}
  }), env);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {text: "Hello from Gemini"});
  assert.equal(outboundRequests.length, 2);
  assert.match(outboundRequests[0].url, /\/v1beta\/models\?key=test-key/);
  assert.match(outboundRequests[1].url, /models\/gemini-2\.5-flash:generateContent/);
  assert.match(outboundRequests[1].url, /key=test-key/);
  assert.deepEqual(JSON.parse(outboundRequests[1].options.body).contents, [
    {parts: [{text: "Explain photosynthesis"}]}
  ]);
});

test("reports Gemini authentication failures without exposing upstream details", async () => {
  globalThis.fetch = async url => String(url).includes("/v1beta/models?")
    ? Response.json({models: [{name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"]}]})
    : new Response("sensitive upstream response", {status: 403});

  const response = await worker.fetch(makeRequest("/api/generate", {
    method: "POST",
    body: {prompt: "Explain photosynthesis"}
  }), env);

  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    error: "Gemini returned HTTP 403. Check that GEMINI_API_KEY is valid and Gemini API access is enabled."
  });
});

test("reports when the API key has no available Gemini Flash model", async () => {
  globalThis.fetch = async () => Response.json({models: [
    {name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"]}
  ]});

  const response = await worker.fetch(makeRequest("/api/generate", {
    method: "POST",
    body: {prompt: "Explain photosynthesis"}
  }), env);

  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    error: "No Gemini Flash model supports generateContent for this API key"
  });
});

test("retries transient Gemini 503 responses", async () => {
  let generateAttempts = 0;
  globalThis.fetch = async url => {
    if (String(url).includes("/v1beta/models?")) {
      return Response.json({models: [
        {name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"]}
      ]});
    }
    generateAttempts++;
    if (generateAttempts < 3) return new Response(null, {status: 503});
    return Response.json({candidates: [{content: {parts: [{text: "Retry succeeded"}]}}]});
  };

  const response = await worker.fetch(makeRequest("/api/generate", {
    method: "POST",
    body: {prompt: "Explain osmosis"}
  }), env);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {text: "Retry succeeded"});
  assert.equal(generateAttempts, 3);
});

test("falls back to another available Flash model after a transient 503", async () => {
  let liteGenerateAttempts = 0;
  globalThis.fetch = async url => {
    if (String(url).includes("/v1beta/models?")) {
      return Response.json({models: [
        {name: "models/gemini-2.5-flash-lite", supportedGenerationMethods: ["generateContent"]},
        {name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"]}
      ]});
    }
    if (String(url).includes("gemini-2.5-flash-lite")) {
      liteGenerateAttempts++;
      return new Response(null, {status: 503});
    }
    return Response.json({candidates: [{content: {parts: [{text: "Fallback succeeded"}]}}]});
  };

  const response = await worker.fetch(makeRequest("/api/generate", {
    method: "POST",
    body: {prompt: "Explain osmosis"}
  }), env);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {text: "Fallback succeeded"});
  assert.equal(liteGenerateAttempts, 3);
});

test("rejects oversized prompts before calling Gemini", async () => {
  globalThis.fetch = () => {
    throw new Error("Gemini must not be called");
  };
  const response = await worker.fetch(makeRequest("/api/generate", {
    method: "POST",
    body: {prompt: "x".repeat(12001)}
  }), env);
  assert.equal(response.status, 413);
});

test("enforces the configured per-IP rate limit", async () => {
  const limitedEnv = {
    ...env,
    AI_RATE_LIMIT: {limit: async () => ({success: false})}
  };
  const response = await worker.fetch(makeRequest("/api/generate", {
    method: "POST",
    body: {prompt: "hello"}
  }), limitedEnv);
  assert.equal(response.status, 429);
});
