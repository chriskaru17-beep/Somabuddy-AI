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
  const response = await worker.fetch(makeRequest("/health"), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), env.ALLOWED_ORIGIN);
  assert.deepEqual(await response.json(), {ok: true});
});

test("health can be checked without an Origin header", async () => {
  const request = new Request("https://worker.example/health");
  const response = await worker.fetch(request, env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {ok: true});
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
  let outboundRequest;
  globalThis.fetch = async (url, options) => {
    outboundRequest = {url: String(url), options};
    return Response.json({candidates: [{content: {parts: [{text: "Hello from Gemini"}]}}]});
  };

  const response = await worker.fetch(makeRequest("/api/generate", {
    method: "POST",
    body: {prompt: "Explain photosynthesis"}
  }), env);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {text: "Hello from Gemini"});
  assert.match(outboundRequest.url, /models\/gemini-2\.5-flash:generateContent/);
  assert.match(outboundRequest.url, /key=test-key/);
  assert.deepEqual(JSON.parse(outboundRequest.options.body).contents, [
    {parts: [{text: "Explain photosynthesis"}]}
  ]);
});

test("reports Gemini authentication failures without exposing upstream details", async () => {
  globalThis.fetch = async () => new Response("sensitive upstream response", {status: 403});

  const response = await worker.fetch(makeRequest("/api/generate", {
    method: "POST",
    body: {prompt: "Explain photosynthesis"}
  }), env);

  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    error: "Gemini returned HTTP 403. Check that GEMINI_API_KEY is valid and Gemini API access is enabled."
  });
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
