const GEMINI_MODEL = "gemini-2.5-flash";
const MAX_PROMPT_LENGTH = 12000;

function corsHeaders(origin, allowedOrigin) {
  const headers = new Headers({
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin"
  });
  if (origin === allowedOrigin) headers.set("Access-Control-Allow-Origin", origin);
  return headers;
}

function jsonResponse(data, status, headers) {
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), {status, headers});
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    const headers = corsHeaders(origin, env.ALLOWED_ORIGIN);

    if (request.method === "OPTIONS") {
      return new Response(null, {status: 204, headers});
    }

    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return jsonResponse({ok: Boolean(env.GEMINI_API_KEY)}, env.GEMINI_API_KEY ? 200 : 503, headers);
    }

    if (origin !== env.ALLOWED_ORIGIN) {
      return jsonResponse({error: "Origin not allowed"}, 403, headers);
    }

    if (url.pathname !== "/api/generate" || request.method !== "POST") {
      return jsonResponse({error: "Not found"}, 404, headers);
    }

    if (!env.GEMINI_API_KEY) {
      return jsonResponse({error: "AI service is not configured"}, 503, headers);
    }

    let payload;
    try {
      if (Number(request.headers.get("Content-Length")) > MAX_PROMPT_LENGTH * 2) {
        return jsonResponse({error: "Prompt is too large"}, 413, headers);
      }
      payload = await request.json();
    } catch {
      return jsonResponse({error: "Expected a JSON request"}, 400, headers);
    }

    if (typeof payload.prompt !== "string" || !payload.prompt.trim()) {
      return jsonResponse({error: "A prompt is required"}, 400, headers);
    }
    if (payload.prompt.length > MAX_PROMPT_LENGTH) {
      return jsonResponse({error: "Prompt is too large"}, 413, headers);
    }

    const clientIP = request.headers.get("CF-Connecting-IP");
    if (!clientIP) {
      return jsonResponse({error: "Unable to identify request"}, 400, headers);
    }
    const {success} = await env.AI_RATE_LIMIT.limit({key: clientIP});
    if (!success) {
      return jsonResponse({error: "Too many requests. Please try again shortly."}, 429, headers);
    }

    let geminiResponse;
    try {
      geminiResponse = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
        {
          method: "POST",
          headers: {"Content-Type": "application/json"},
          body: JSON.stringify({
            contents: [{parts: [{text: payload.prompt}]}],
            generationConfig: {maxOutputTokens: 1024, temperature: 0.6}
          }),
          signal: AbortSignal.timeout(20000)
        }
      );
    } catch {
      return jsonResponse({error: "Gemini could not be reached"}, 502, headers);
    }

    if (!geminiResponse.ok) {
      let error = `Gemini returned HTTP ${geminiResponse.status}.`;
      if (geminiResponse.status === 401 || geminiResponse.status === 403) {
        error += " Check that GEMINI_API_KEY is valid and Gemini API access is enabled.";
      } else if (geminiResponse.status === 404) {
        error += " The configured Gemini model was not found.";
      } else if (geminiResponse.status === 429) {
        error += " Check the Gemini API quota and billing limits.";
      }
      return jsonResponse({error}, 502, headers);
    }

    let result;
    try {
      result = await geminiResponse.json();
    } catch {
      return jsonResponse({error: "Gemini returned an invalid response"}, 502, headers);
    }
    const text = result.candidates?.[0]?.content?.parts
      ?.map(part => part.text || "")
      .join("")
      .trim();
    if (!text) {
      return jsonResponse({error: "Gemini returned no answer"}, 502, headers);
    }

    return jsonResponse({text}, 200, headers);
  }
};
