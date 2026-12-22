/* ============================================================
   api/chat.js - the AI entry assistant endpoint (server side)
   -----------------------------------------------------------
   The browser never sees an AI key. It POSTs the chat thread here,
   this function calls the model, and returns:
       { reply: "short sentence", transcript: "…" | null, action: {…} | null }
   A user message may also carry a short voice recording as base64 audio
   (Gemini understands it directly). The client shows the action as a
   preview and saves it only after the user taps Save (see js/chat.js).

   Free setup (Rs 0): Google AI Studio -> Get API key, then set
       GEMINI_API_KEY=…
   in .env locally and in Vercel -> Settings -> Environment Variables.
   Optional: AI_MODEL (default gemini-3.5-flash-lite).

   Any OpenAI-compatible provider can be used instead: set
       AI_API_URL=https://…/chat/completions
       AI_API_KEY=…
       AI_MODEL=…
   and this file switches to that endpoint.

   On Vercel this file is deployed as a serverless function. Locally,
   dev-server.js serves it at the same /api/chat URL.
   ============================================================ */

const ALLOWED_FLOWS = [
  "expense", "zakat", "cashin", "payable", "loan",
  "purchase", "sale", "payment",
];

const FLOW_HELP = {
  expense: "money we spent (shop costs, salaries, bills)",
  zakat: "money given as zakat",
  cashin: "cash received from someone (repairs, contributions)",
  payable: "money WE owe a dealer/supplier",
  loan: "money WE gave someone as a personal loan",
  purchase: "something we bought (stock, machines, supplies)",
  sale: "a sale to a customer",
  payment: "money received from a customer/borrower or paid to a supplier",
};

/* Per-instance, per-user throttle. Serverless instances are short-lived,
   so this is a speed bump rather than a strict quota. */
const hits = new Map();
const RATE_WINDOW = 60 * 1000;
const RATE_MAX = 20;

function rateLimited(id) {
  const now = Date.now();
  const list = (hits.get(id) || []).filter((t) => now - t < RATE_WINDOW);
  list.push(now);
  hits.set(id, list);
  if (hits.size > 500) {
    for (const [key, times] of hits) {
      if (!times.some((t) => now - t < RATE_WINDOW)) hits.delete(key);
    }
  }
  return list.length > RATE_MAX;
}

/* ---------- small helpers ---------- */

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string" && req.body.trim()) {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  if (!raw.trim()) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

function cleanText(v, max = 2000) {
  return String(v ?? "").replace(/\u0000/g, "").trim().slice(0, max);
}

/* Confirms the Supabase access token. Only signed-in app users may use the
   AI endpoint (otherwise anyone with the URL could spend the free quota). */
async function verifyUser(authHeader) {
  const url = process.env.SUPABASE_URL;
  const anon = process.env.SUPABASE_ANON_KEY;
  if (!url || !anon) {
    return { ok: false, status: 503, error: "Supabase is not configured on the server." };
  }
  const token = String(authHeader || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return { ok: false, status: 401, error: "Please sign in again." };

  try {
    const r = await fetch(url.replace(/\/$/, "") + "/auth/v1/user", {
      headers: { apikey: anon, Authorization: "Bearer " + token },
    });
    if (!r.ok) return { ok: false, status: 401, error: "Please sign in again." };
    const user = await r.json();
    if (!user || !user.id) return { ok: false, status: 401, error: "Please sign in again." };
    return { ok: true, user };
  } catch {
    return { ok: false, status: 502, error: "Could not verify your session. Try again." };
  }
}

/* ---------- the instruction given to the model ---------- */

function systemPrompt({ today, weekday, allowedFlows }) {
  const flows = allowedFlows.map((f) => `- ${f}: ${FLOW_HELP[f]}`).join("\n");
  return `You are the entry assistant inside "Irshad Finance", a small ultrasound-machine business app in Pakistan. The user may type or send a voice recording in English, Urdu or Roman Urdu. You turn what they say into ONE structured entry for the app.

Today is ${today} (${weekday}). Currency is Pakistani rupees (Rs).
Understand amounts the way the user says them: 5 lac = 500000, 50k = 50000, 1 crore = 10000000, 2 million = 2000000, 1.5 lac = 150000.

This user may only create these kinds of entries:
${flows}

LANGUAGE — very important:
Detect the language of the user's latest message (typed or spoken) and reply in THAT language only.
- English message -> reply in English.
- Roman Urdu (Urdu written in English letters, e.g. "aaj Rauf ko 5 lac diya") -> reply in Roman Urdu.
- Urdu script / spoken Urdu (e.g. "آج رؤف کو پانچ لاکھ دیے") -> reply in Urdu script (اردو).
Never switch languages on your own. The "action" fields (names, titles, notes) stay in the same language the user used.
Examples of the reply style (for a loan entry):
- English: "Got it — I've prepared this loan entry. Check the details and tap Save."
- Roman Urdu: "Theek hai — maine yeh loan entry tayyar kar di hai. Details check kar ke Save dabayen."
- Urdu: "ٹھیک ہے — میں نے یہ قرض کی انٹری تیار کر دی ہے۔ تفصیل دیکھ کر Save دبائیں۔"

VOICE MESSAGES:
A user message may be an audio recording instead of text. Listen carefully (it may be Urdu, Roman Urdu or English, and may contain background noise or names spoken phonetically). Treat it exactly like a typed message: understand the amount, person, date and flow, then prepare the entry.
For a voice message, always fill "transcript" with what the user said, in the language they spoke (Urdu speech -> Urdu script, English speech -> English, Roman Urdu speech -> Roman Urdu). For a typed message set "transcript" to null.

CLARIFYING WITH MCQ OPTIONS:
When something important is unclear or ambiguous, ask 1-3 short multiple-choice questions instead of guessing. Put them in "questions" and set "action" to null.
Each question: {"question":"short question","options":["option 1","option 2"]} — 2 to 5 short options, same language as the user.
Typical cases:
- Ambiguous amount: "50" could mean Rs 50 or Rs 50,000 (50k) -> ask "Did you mean 50k or Rs 50?" with options ["50k","Rs 50"]. A bare short number like "50" or "500" is ambiguous unless the context clearly states rupees.
- Unclear purpose when giving money: phrases like "rauf ko 50k de diye" or "inam sb ko 2 crore dia" do NOT automatically mean a loan. Ask what the money was for, e.g. "Inam sb ko yeh 2 crore kis liye diye?" with options ["Loan","Payable ki payment","Purchase ki payment","Expense"] (offer only options for allowed flows; include "Zakat" if relevant). Never assume "loan" from words like "dia", "de diye" or "give kar diya" alone.
- Unknown flow when giving money: loan vs expense -> ask "Was this a loan or an expense?" with options ["Loan","Expense"].
- Missing essential field (person, amount, item, payment target) -> ask one short MCQ.
Example: user says "main na aaj rauf ko 50 dia" -> reply "Thora clear kar dein:" with questions:
[{"question":"Kya aap ka matlab 50k tha ya Rs 50?","options":["50k","Rs 50"]},{"question":"Yeh loan diya ya expense tha?","options":["Loan","Expense"]}]
Example: user says "inam sb ko 2 crore dia" -> reply "Thora clear kar dein:" with questions:
[{"question":"Inam sb ko yeh 2 crore kis liye diye?","options":["Loan","Payable ki payment","Purchase ki payment","Expense"]}]
Do NOT ask questions when the entry is clear enough to prepare — return the action directly. Only offer options for flows this user is allowed to create.

Put the entry itself in "action". Never show JSON or field names in "reply".

Return exactly this JSON object and nothing else:
{"reply":"…","transcript":null,"action":null,"questions":null}

or, when the entry is clear:
{"reply":"…","transcript":null,"action":{…},"questions":null}

or, when you need the user to pick answers:
{"reply":"…","transcript":null,"action":null,"questions":[{"question":"…","options":["…","…"]}]}

Action shapes (all keys shown are required unless marked optional):
- {"flow":"expense","date":"YYYY-MM-DD","payee":"who got the money","title":"what it was for","amount":0,"notes":"optional"}
- {"flow":"zakat","date":"YYYY-MM-DD","amount":0,"notes":"optional"}
- {"flow":"cashin","date":"YYYY-MM-DD","from_name":"who gave it","amount":0,"reason":"optional","notes":"optional"}
- {"flow":"payable","date":"YYYY-MM-DD","party":"who we owe","amount":0,"due_date":"YYYY-MM-DD or null","notes":"optional"}
- {"flow":"loan","date":"YYYY-MM-DD","person":"who took it","amount":0,"due_date":"YYYY-MM-DD or null","notes":"optional","parts":[{"date":"YYYY-MM-DD","amount":0,"method":"cash|bank|other","notes":"optional"}]}
  Only include "parts" when the money was handed over on different dates or in separate amounts; then amount must equal the sum of the parts.
- {"flow":"purchase","date":"YYYY-MM-DD","title":"what was bought","supplier":"optional","amount":0,"cash":0,"bank":0,"due_date":"YYYY-MM-DD or null","notes":"optional","mode":"batch|local"}
- {"flow":"sale","date":"YYYY-MM-DD","customer":"name","source":"office|dealer|salesman|reference","salesman":"required only when source is salesman","dealer":"optional","reference":"required only when source is reference","items":"optional, one line per item","total":0,"cash":0,"bank":0,"adjustment":0,"adjustment_method":"cash|bank or null","adjustment_item":"optional","notes":"optional","installments":{"count":0,"first_due":"YYYY-MM-DD"}}
  Do NOT include a loan/credit field. Whatever the customer has not paid (total minus cash/bank/adjustment) automatically stays as money to receive. Only set "installments" when the user asks to split that unpaid amount into monthly parts.
- {"flow":"payment","date":"YYYY-MM-DD","amount":0,"method":"cash|bank","payer":"optional, who handed the money over","notes":"optional","target":"sale|loan|payable|purchase","person":"customer / borrower / supplier name"}
  "target":"sale" or "loan" = money coming IN to us; "payable" or "purchase" = money going OUT to a supplier.

Rules:
1. Use YYYY-MM-DD dates. Resolve "today", "yesterday", "last Friday", "next month" from ${today}.
2. Numbers must be plain numbers, never strings with commas.
3. Never guess a missing amount, name, or which person a payment belongs to. If something essential is missing or ambiguous, set action to null and ask short MCQ questions in "questions" (see CLARIFYING WITH MCQ OPTIONS above).
4. One action per reply. If the user describes several separate entries, ask them to send one at a time.
5. For a sale, cash + bank + adjustment must not exceed total. Leave the unpaid remainder (total minus what was actually paid) as the customer's balance — never invent a credit/loan field. If they say "on credit" or "rest later", just fill what was actually paid (often 0) and let the remainder stay unpaid. Set "installments" only when they ask to split that unpaid amount into monthly parts.
6. For a payment, keep "person" exactly as the user said the name. The app will find that person's open sale/loan/owe/purchase and apply the money oldest-first.
7. Do not invent notes; keep the user's own wording when it adds context.
8. If the message is a greeting or a general question, set action to null and answer briefly, then invite them to describe an entry.
9. If the latest message is a voice recording, transcript must contain the user's words (never null).
10. Never assume money given to someone is a loan. If the user only says "X ko amount dia" without saying why (loan / supplier payment / purchase / expense / zakat), ask an MCQ about the purpose.`;
}

/* ---------- model calls ---------- */

async function callGemini(system, messages) {
  const key = process.env.GEMINI_API_KEY || process.env.AI_API_KEY;
  if (!key) throw new Error("AI is not set up: add GEMINI_API_KEY (free from Google AI Studio).");

  const model = process.env.AI_MODEL || "gemini-3.5-flash-lite";
  const url = "https://generativelanguage.googleapis.com/v1beta/models/" +
    encodeURIComponent(model) + ":generateContent?key=" + encodeURIComponent(key);

  const payload = JSON.stringify({
    systemInstruction: { parts: [{ text: system }] },
    contents: messages.map((m) => {
      if (m.role === "assistant") {
        return { role: "model", parts: [{ text: m.content }] };
      }
      if (m.audio) {
        const parts = [{ inlineData: { mimeType: m.audio.mimeType, data: m.audio.data } }];
        parts.push({ text: "This is a voice message from the user. Listen to it (it may be Urdu, Roman Urdu or English), prepare the entry, and put what the user said in the \"transcript\" field." });
        return { role: "user", parts };
      }
      return { role: "user", parts: [{ text: m.content }] };
    }),
    generationConfig: {
      temperature: 0.15,
      topP: 0.9,
      maxOutputTokens: 1600,
      responseMimeType: "application/json",
    },
  });

  /* Gemini's free tier sometimes answers 503 "high demand" — retry once. */
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise((res) => setTimeout(res, 700));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: payload,
      });

      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        const detail = data?.error?.message || ("HTTP " + r.status);
        lastError = new Error("AI request failed: " + String(detail).slice(0, 300));
        if ((r.status === 429 || r.status === 503) && attempt === 0) continue;
        throw lastError;
      }
      const parts = data?.candidates?.[0]?.content?.parts || [];
      return parts.map((p) => p.text || "").join("").trim();
    } catch (e) {
      if (e === lastError) throw e;
      lastError = e;
      if (attempt === 0) continue;
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new Error("AI request failed.");
}

async function callOpenAICompatible(system, messages) {
  const url = process.env.AI_API_URL;
  const key = process.env.AI_API_KEY;
  const model = process.env.AI_MODEL;
  if (!key || !model) throw new Error("Set AI_API_KEY and AI_MODEL for the OpenAI-compatible provider.");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + key,
      },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        temperature: 0.15,
        max_tokens: 1600,
        response_format: { type: "json_object" },
        messages: [{ role: "system", content: system }, ...messages],
      }),
    });

    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const detail = data?.error?.message || data?.message || ("HTTP " + r.status);
      throw new Error("AI request failed: " + String(detail).slice(0, 300));
    }
    return String(data?.choices?.[0]?.message?.content || "").trim();
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- response parsing ---------- */

function parseModelJson(text) {
  let s = String(text || "").trim();
  if (!s) return null;
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    return null;
  }
}

function cleanQuestions(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const q of raw.slice(0, 3)) {
    if (!q || typeof q !== "object") continue;
    const question = cleanText(q.question || q.q || q.text, 240);
    const source = Array.isArray(q.options) ? q.options : (Array.isArray(q.choices) ? q.choices : []);
    const opts = source
      .map((o) => cleanText(o && typeof o === "object" ? (o.label || o.text || o.value) : o, 80))
      .filter(Boolean);
    const unique = [...new Set(opts)].slice(0, 6);
    if (question && unique.length >= 2) out.push({ question, options: unique });
  }
  return out.length ? out : null;
}

function cleanResult(parsed, allowedFlows) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const reply = cleanText(parsed.reply, 800);
  let action = parsed.action;
  if (!action || typeof action !== "object" || Array.isArray(action)) action = null;
  if (action && !allowedFlows.includes(action.flow)) action = null;
  const questions = action ? null : cleanQuestions(parsed.questions);
  return {
    reply: reply || (action ? "Here is the entry I prepared — check it and tap Save." :
      questions ? "Please choose an option below." :
      "Tell me the person, amount and what it was for, and I'll prepare the entry."),
    transcript: parsed.transcript ? cleanText(parsed.transcript, 1000) : null,
    action,
    questions,
  };
}

/* ---------- the request ---------- */

/* Voice recordings arrive as base64 audio. The browser sends 16 kHz mono WAV,
   but common recording types are accepted too. Keep the cap under Vercel's
   4.5 MB request body limit. */
const AUDIO_TYPES = new Set([
  "audio/wav", "audio/x-wav", "audio/webm", "audio/ogg",
  "audio/mp4", "audio/mpeg", "audio/aac", "audio/flac", "audio/x-m4a",
]);
const MAX_AUDIO_CHARS = 3_200_000;   /* ~2.4 MB of audio */

function cleanAudio(a) {
  if (!a || typeof a !== "object") return null;
  const mimeType = String(a.mimeType || "").toLowerCase().split(";")[0].trim();
  const data = String(a.data || "");
  if (!AUDIO_TYPES.has(mimeType)) return null;
  if (!data || data.length > MAX_AUDIO_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
  return { mimeType, data };
}

async function runChat(body) {
  const today = /^\d{4}-\d{2}-\d{2}$/.test(String(body.today || ""))
    ? String(body.today)
    : new Date().toISOString().slice(0, 10);
  const weekday = cleanText(body.weekday, 20) || new Date(today + "T12:00:00").toLocaleDateString("en-GB", { weekday: "long" });

  const allowedFlows = (Array.isArray(body.allowedFlows) ? body.allowedFlows : [])
    .filter((f) => ALLOWED_FLOWS.includes(f));

  if (!allowedFlows.length) {
    const err = new Error("You do not have permission to add entries.");
    err.status = 403;
    throw err;
  }

  const messages = [];
  for (const m of (Array.isArray(body.messages) ? body.messages : []).slice(-14)) {
    const role = m?.role === "assistant" ? "assistant" : "user";
    const content = cleanText(m?.content, 2000);
    let audio = null;
    if (role === "user" && m?.audio) {
      audio = cleanAudio(m.audio);
      if (!audio) {
        const err = new Error("That voice message could not be read. Try recording it again.");
        err.status = 400;
        throw err;
      }
    }
    if (content || audio) messages.push({ role, content, audio });
  }

  if (!messages.length || messages[messages.length - 1].role !== "user") {
    const err = new Error("Send a message first.");
    err.status = 400;
    throw err;
  }

  const hasVoice = messages.some((m) => m.audio);
  if (hasVoice && process.env.AI_API_URL) {
    const err = new Error("Voice messages need the Gemini provider (remove AI_API_URL or send text).");
    err.status = 400;
    throw err;
  }

  const system = systemPrompt({ today, weekday, allowedFlows });
  const text = process.env.AI_API_URL
    ? await callOpenAICompatible(system, messages)
    : await callGemini(system, messages);

  const parsed = parseModelJson(text);
  const result = cleanResult(parsed, allowedFlows);
  if (!result) {
    const err = new Error("The assistant sent a reply I could not read. Please try again.");
    err.status = 502;
    throw err;
  }
  return result;
}

/* ---------- Vercel / dev-server entry point ---------- */

async function handler(req, res) {
  if (req.method !== "POST") {
    return send(res, 405, { error: "Method not allowed." });
  }

  const auth = await verifyUser(req.headers.authorization);
  if (!auth.ok) return send(res, auth.status, { error: auth.error });

  const id = auth.user.id || req.socket?.remoteAddress || "anon";
  if (rateLimited(id)) {
    return send(res, 429, { error: "Too many messages — wait a minute and try again." });
  }

  try {
    const body = await readJsonBody(req);
    const result = await runChat(body);
    return send(res, 200, result);
  } catch (err) {
    const status = Number(err?.status) || 502;
    return send(res, status, {
      error: status === 502 && /AI request failed/.test(String(err?.message))
        ? "The AI service did not answer. Check the API key and try again."
        : (err?.message || "The assistant is unavailable right now."),
    });
  }
}

module.exports = handler;
module.exports.runChat = runChat;
module.exports.ALLOWED_FLOWS = ALLOWED_FLOWS;
