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

async function findFlashModels(apiKey) {
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
    {signal: AbortSignal.timeout(10000)}
  );
  if (!response.ok) throw new Error(`Gemini model discovery returned HTTP ${response.status}`);

  const {models = []} = await response.json();
  const flashModels = models.filter(model =>
    /gemini-[^/]*flash/i.test(model.name || "") &&
    model.supportedGenerationMethods?.includes("generateContent")
  );
  flashModels.sort((left, right) => {
    const leftPreview = /preview|experimental/i.test(left.name);
    const rightPreview = /preview|experimental/i.test(right.name);
    if (leftPreview !== rightPreview) return leftPreview ? 1 : -1;

    const leftLite = /flash-lite/i.test(left.name);
    const rightLite = /flash-lite/i.test(right.name);
    if (leftLite !== rightLite) return leftLite ? -1 : 1;

    const version = name => (name.match(/gemini-([\d.]+)-flash/i)?.[1] || "")
      .split(".")
      .map(Number);
    const a = version(left.name);
    const b = version(right.name);
    for (let index = 0; index < Math.max(a.length, b.length); index++) {
      const difference = (b[index] || 0) - (a[index] || 0);
      if (difference) return difference;
    }
    return Number(/preview|experimental/i.test(left.name)) -
      Number(/preview|experimental/i.test(right.name));
  });

  if (!flashModels.length) throw new Error("No Gemini Flash model supports generateContent for this API key");
  return flashModels.map(model => model.name.replace(/^models\//, ""));
}

async function generateWithRetry(url, options) {
  let response;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const attemptOptions = {
        ...options,
        signal: AbortSignal.timeout(30000)
      };
      response = await fetch(url, attemptOptions);
    } catch {
      if (attempt === 2) throw new Error("Gemini could not be reached");
      await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
      continue;
    }

    if (response?.ok || ![429, 500, 502, 503, 504].includes(response?.status)) {
      return response;
    }
    if (attempt < 2) {
      await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
    }
  }
  return response;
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
      if (!env.GEMINI_API_KEY) {
        return jsonResponse({ok: false, error: "GEMINI_API_KEY is not configured"}, 503, headers);
      }
      try {
        const models = await findFlashModels(env.GEMINI_API_KEY);
        return jsonResponse({ok: true, model: models[0]}, 200, headers);
      } catch (error) {
        return jsonResponse({ok: false, error: error.message}, 503, headers);
      }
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

    let models;
    try {
      models = await findFlashModels(env.GEMINI_API_KEY);
    } catch (error) {
      return jsonResponse({error: error.message}, 502, headers);
    }

    let geminiResponse;
    let model;
    for (const candidate of models.slice(0, 3)) {
      model = candidate;
      try {
        geminiResponse = await generateWithRetry(
          `https://generativelanguage.googleapis.com/v1beta/${candidate.startsWith("models/") ? candidate : `models/${candidate}`}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
          {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({
              contents: [{parts: [{text: payload.prompt}]}],
              generationConfig: {maxOutputTokens: 1024, temperature: 0.6}
            })
          }
        );
      } catch {
        continue;
      }
      if (geminiResponse?.ok) break;
      if (![429, 500, 502, 503, 504].includes(geminiResponse?.status)) break;
    }

    if (!geminiResponse?.ok && !geminiResponse) {
      return jsonResponse({error: "Gemini could not be reached"}, 502, headers);
    }
    if (!geminiResponse.ok) {
      let error = `Gemini returned HTTP ${geminiResponse.status}.`;
      if (geminiResponse.status === 401 || geminiResponse.status === 403) {
        error += " Check that GEMINI_API_KEY is valid and Gemini API access is enabled.";
      } else if (geminiResponse.status === 404) {
        error += ` The available model ${model} was not found; retry or check API access.`;
      } else if (geminiResponse.status === 429) {
        error += " Check the Gemini API quota and billing limits.";
      } else if (geminiResponse.status === 503) {
        error += " Gemini is temporarily overloaded. Retrying shortly should help.";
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
