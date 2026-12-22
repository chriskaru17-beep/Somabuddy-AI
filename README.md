# 🤖 SomaBuddy AI — Your KCSE Study Buddy That Never Sleeps

> AI that explains, quizzes, marks your answers, and plans your KCSE success — in Simple

## Supporting SomaBuddy

The Support SomaBuddy tab offers optional, manual M-Pesa Send Money instructions. The site does not initiate payments or verify, refund, or issue receipts for them. Do not enter or share an M-Pesa PIN or one-time password on the site.

## Gemini AI setup and deployment

The GitHub Pages site calls Google Gemini through a Cloudflare Worker. The Gemini API key belongs only in the Worker secret store, never in `index.html` or a GitHub Pages setting.

1. Create a Gemini API key in [Google AI Studio](https://aistudio.google.com/apikey).
2. Install Wrangler and authenticate with the Cloudflare account that will host the Worker: `npm install --global wrangler` then `wrangler login`.
3. From the repository root, set the API key as a Worker secret: `wrangler secret put GEMINI_API_KEY`.
4. Deploy the proxy: `wrangler deploy`.
5. Cloudflare will show the deployed Worker URL. In `index.html`, set `API_BASE` to that Worker’s `/api/generate` endpoint and push the update to `main`. GitHub Pages will publish the site.

The Worker permits requests only from this site's GitHub Pages origin, caps prompts at 12,000 characters, and applies a coarse per-IP limit of 10 requests per minute. It discovers an available Gemini Flash model for the configured key instead of relying on a retired or inaccessible hard-coded model name. Configure a Gemini API quota/budget in Google Cloud as an additional safeguard. Cloudflare's rate limit is not a billing guarantee; monitor usage and rotate the Gemini key if it is exposed.

To run the Worker tests with Node.js 18 or newer: `node --test worker/index.test.mjs`.
