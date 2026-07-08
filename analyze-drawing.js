// Cloudflare Pages Function
// Path in repo: /functions/api/analyze-drawing.js
// Callable at: https://<your-site>/api/analyze-drawing
//
// Fully free version: OCR via Google Cloud Vision (free up to 1,000
// images/month) + structured parsing and hull-type guessing via
// Cloudflare Workers AI (free up to 10,000 neurons/day, no card
// required). No Anthropic API key needed for this version.
//
// Requires:
//   1. An environment variable GOOGLE_VISION_API_KEY (Settings ->
//      Environment variables in the Cloudflare Pages dashboard).
//   2. An "AI" binding on this Pages project (Settings -> Functions ->
//      Bindings -> add binding -> type "AI", variable name "AI"). This
//      is a checkbox/dropdown in the dashboard, not a secret key.
//
// Scope of this v1: image files only (PNG/JPG). PDF is not supported -
// Google Cloud Vision's synchronous images:annotate endpoint only takes
// raster images; PDF would need the separate async files:annotate
// endpoint, left as a follow-up.
//
// Pipeline:
//   1. OCR the image with Google Cloud Vision (DOCUMENT_TEXT_DETECTION)
//   2. Ask a free Workers AI text model (Llama 3.1 8B) to pull
//      structured principal dimensions out of the raw OCR text as
//      JSON - more robust than regex against label wording variations.
//      Falls back to the regex matcher if this fails for any reason.
//   3. Ask a free Workers AI vision model (Llama 3.2 11B Vision) for a
//      rough opinion on hull type and vessel type from the image -
//      explicitly a suggestion, not a precise measurement. Skipped
//      gracefully if it fails.

const TEXT_MODEL = "@cf/meta/llama-3.1-8b-instruct";
const VISION_MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";

function extractNumber(text, patterns) {
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1]) {
      const val = parseFloat(m[1].replace(",", "."));
      if (!Number.isNaN(val)) return val;
    }
  }
  return null;
}

function regexFallbackParticulars(text) {
  return {
    loa: extractNumber(text, [/LENGTH\s*O\.?A\.?[^\d]{0,20}([\d]+\.?\d*)\s*M/i]),
    lbp: extractNumber(text, [/LENGTH\s*B\.?P\.?[^\d]{0,20}([\d]+\.?\d*)\s*M/i]),
    beam: extractNumber(text, [/BREADTH[^\d]{0,20}([\d]+\.?\d*)\s*M/i]),
    depth: extractNumber(text, [/DEPTH[^\d]{0,20}([\d]+\.?\d*)\s*M/i]),
    draft: extractNumber(text, [/DRAFT[^\d]{0,20}([\d]+\.?\d*)\s*M/i])
  };
}

// Pulls the first {...} JSON block out of a model's text response,
// tolerating stray text/markdown fences around it.
function parseJsonLoose(text) {
  if (!text) return null;
  const cleaned = text.replace(/```json|```/g, "").trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try { return JSON.parse(match[0]); } catch { return null; }
}

function arrayBufferToBase64(buffer) {
  let binary = "";
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function callWorkersAIText(ai, ocrText) {
  const prompt =
    "Below is raw OCR text extracted from a ship/boat general-arrangement drawing's " +
    "principal-dimensions title block. Extract these fields if present, as plain " +
    "numbers in meters (convert if given in another unit - just return the meter " +
    "value): loa (length overall), lbp (length between perpendiculars), beam " +
    "(breadth), depth, draft. If a field is not present, use null. Respond with " +
    "ONLY a JSON object, no other text, no markdown fences, in this exact shape: " +
    "{\"loa\":number|null,\"lbp\":number|null,\"beam\":number|null,\"depth\":number|null,\"draft\":number|null}\n\n" +
    "OCR TEXT:\n" + ocrText;

  const result = await ai.run(TEXT_MODEL, {
    messages: [
      { role: "system", content: "You are a precise data-extraction assistant. Reply with strictly valid JSON only, nothing else." },
      { role: "user", content: prompt }
    ],
    max_tokens: 300
  });
  const text = result?.response || "";
  return parseJsonLoose(text);
}

async function callWorkersAIVision(ai, bytes) {
  const prompt =
    "Look at this ship/boat general-arrangement drawing. Based on the hull cross-sections " +
    "and profile view, give your best judgment on: hullType (\"monohull\" or \"catamaran\"), " +
    "vesselType (\"sail\", \"power\", or \"barge\"). This is a rough visual impression, not a " +
    "precise measurement - if genuinely unsure, still give your best guess. Respond with ONLY " +
    "a JSON object, no other text, no markdown fences, in this exact shape: " +
    "{\"hullType\":\"monohull\"|\"catamaran\",\"vesselType\":\"sail\"|\"power\"|\"barge\",\"confidence\":\"low\"|\"medium\"|\"high\"}";

  const result = await ai.run(VISION_MODEL, {
    image: Array.from(bytes),
    prompt: prompt,
    max_tokens: 200
  });
  const text = result?.response || result?.description || "";
  return parseJsonLoose(text);
}

export async function onRequestPost(context) {
  const { request, env } = context;

  if (!env.GOOGLE_VISION_API_KEY) {
    return new Response(
      JSON.stringify({ ok: false, error: "GOOGLE_VISION_API_KEY is not configured on the server." }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }

  let file;
  try {
    const formData = await request.formData();
    file = formData.get("file");
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: "Could not read uploaded file." }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  if (!file || typeof file.arrayBuffer !== "function") {
    return new Response(
      JSON.stringify({ ok: false, error: "No file provided." }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  if (file.type === "application/pdf") {
    return new Response(
      JSON.stringify({ ok: false, error: "PDF analysis is not supported yet - please export the drawing as PNG/JPG for now." }),
      { status: 415, headers: { "Content-Type": "application/json" } }
    );
  }

  const buffer = await file.arrayBuffer();
  const base64 = arrayBufferToBase64(buffer);

  // Step 1: OCR via Google Cloud Vision
  let visionData;
  try {
    const visionRes = await fetch(
      `https://vision.googleapis.com/v1/images:annotate?key=${env.GOOGLE_VISION_API_KEY}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requests: [{ image: { content: base64 }, features: [{ type: "DOCUMENT_TEXT_DETECTION" }] }]
        })
      }
    );
    visionData = await visionRes.json();
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, error: "Vision API request failed: " + String(err) }),
      { status: 502, headers: { "Content-Type": "application/json" } }
    );
  }

  const text = visionData?.responses?.[0]?.fullTextAnnotation?.text || "";
  if (!text) {
    return new Response(
      JSON.stringify({ ok: true, text: "", particulars: {}, hullGuess: null, note: "No text detected in the image." }),
      { headers: { "Content-Type": "application/json" } }
    );
  }

  // Step 2: structured parsing via free Workers AI text model, falling
  // back to regex if the AI binding is missing or the call fails.
  let particulars = null;
  let parseMethod = "regex";
  if (env.AI) {
    try {
      const parsed = await callWorkersAIText(env.AI, text);
      if (parsed) { particulars = parsed; parseMethod = "workers-ai"; }
    } catch (err) {
      // fall back to regex below
    }
  }
  if (!particulars) particulars = regexFallbackParticulars(text);

  // Step 3: rough hull/vessel type guess via free Workers AI vision
  // model - optional, skipped gracefully on any failure.
  let hullGuess = null;
  if (env.AI) {
    try {
      hullGuess = await callWorkersAIVision(env.AI, new Uint8Array(buffer));
    } catch (err) {
      hullGuess = null;
    }
  }

  return new Response(
    JSON.stringify({ ok: true, text, particulars, parseMethod, hullGuess }),
    { headers: { "Content-Type": "application/json" } }
  );
}
