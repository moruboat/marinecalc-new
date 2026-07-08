# MarineCalc prototype

Static site with 16 marine engineering calculators, a vessel-particulars
input hub, search, and (as of this version) a real drawing-analysis
endpoint for the upload tab.

## Files

- `index.html` — the whole site (HTML/CSS/JS, no build step).
- `functions/api/analyze-drawing.js` — Cloudflare Pages Function that
  reads an uploaded PNG/JPG drawing, sends it to Google Cloud Vision for
  OCR, and pulls out LOA/LBP/Beam/Depth/Draft if it can find them in a
  "PRINCIPAL DIMENSIONS"-style table.

## Deploy (this now requires Cloudflare Pages, not plain GitHub Pages)

Plain GitHub Pages cannot run the `functions/` folder — it only serves
static files. To get the real drawing-analysis feature working, host
through **Cloudflare Pages**, connected to your GitHub repo:

1. Push `index.html` and the `functions/` folder to a GitHub repository.
2. In the Cloudflare dashboard: Workers & Pages -> Create -> Pages ->
   Connect to Git -> select the repository.
3. Build settings: no build command needed, output directory `/`.
4. Deploy. Cloudflare auto-detects the `functions/api/analyze-drawing.js`
   file and exposes it at `/api/analyze-drawing`.

## Required setup: Google Cloud Vision API key (OCR)

1. Create a Google Cloud project (or use an existing one) and enable the
   "Cloud Vision API".
2. Create an API key under APIs & Services -> Credentials. For safety,
   restrict the key to the Vision API only.
3. In the Cloudflare Pages project: Settings -> Environment variables ->
   add a variable named `GOOGLE_VISION_API_KEY` with that key, for both
   Production and Preview. Redeploy after adding it.
4. Free tier: 1,000 Vision API units/month, permanently free (not a trial).
   Beyond that, roughly $1.50 per 1,000 images.

## Optional setup: free structured parsing + hull-type guess (Cloudflare Workers AI)

Without this, the endpoint still works using a regex-based fallback
parser (works for the "PRINCIPAL DIMENSIONS" table style tested so far,
but breaks on differently worded labels). With it, two extra things
happen per upload, using Cloudflare's own free open-source models -
**no API key, no cost, no credit card**:

1. The raw OCR text is sent to a free Llama 3.1 8B model to pull out
   loa/lbp/beam/depth/draft as structured JSON - handles label
   variations (e.g. "L.O.A." vs "LENGTH O.A.") much better than regex.
2. The image itself is sent to a free Llama 3.2 11B Vision model to get
   a rough guess at hull type (monohull/catamaran) and vessel type
   (sail/power/barge), used only to pre-select the hub's dropdowns -
   always double-check it.

Setup: in the Cloudflare Pages project, go to Settings -> Functions ->
Bindings -> Add binding -> type "AI" -> variable name `AI`. That's it,
no key to manage. Free tier: 10,000 Neurons/day, resets daily, no card
required. Quality is a bit behind Claude on messy/unusual label
wording, but is solid for this kind of straightforward table-reading
and monohull/catamaran classification task.

## What's real vs. limited right now

- All 16 calculators: fully functional, client-side only.
- Language toggle (KO/EN/JA), unit toggle (Metric/Imperial), search:
  fully functional.
- Vessel particulars hub, manual entry tab: fully functional.
- Vessel particulars hub, drawing upload tab: **calls a real OCR
  endpoint** once deployed to Cloudflare Pages with the API key set.
  - Supports PNG/JPG only. PDF upload is rejected with an explanit
    message — Vision's synchronous endpoint doesn't take PDF directly;
    that needs the separate async `files:annotate` endpoint, not yet
    implemented here.
  - Extraction is regex-based pattern matching against OCR text tuned to
    a "PRINCIPAL DIMENSIONS" style title-block table (LENGTH O.A.,
    LENGTH B.P., BREADTH, DEPTH, DRAFT). Different drawing layouts or
    label wording may not match — any value it can't find is left blank
    rather than guessed.
  - Always review the extracted numbers in the manual-entry tab before
    hitting "Apply to calculators" — this is OCR text-pattern matching,
    not verified drawing comprehension.
  - When opened as a local file (not deployed) or if the Cloudflare
    Function/API key isn't set up, the upload tab will show a clear
    error message rather than fail silently.
- Ad slots: placeholder blocks only, no ad network integrated yet.

## Custom domain (e.g. marinecalc.com)

In the Cloudflare Pages project: Custom domains -> add `marinecalc.com`.
If the domain is already on Cloudflare DNS this is close to automatic;
otherwise follow Cloudflare's prompts to update DNS at your registrar.
