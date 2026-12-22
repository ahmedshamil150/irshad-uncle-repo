/* ============================================================
   chat.js - "Chat" tab: describe an entry, AI prepares it
   -----------------------------------------------------------
   The user types plain language ("gave 5 lac to Rauf today").
   sendChat() posts the thread to /api/chat (api/chat.js holds the
   AI key), the model replies with a short sentence + ONE structured
   action. validateChatAction() checks it against the signed-in
   person's permissions and the table rules, then drawChatEntry()
   shows a preview card. NOTHING is saved until the user taps Save:
   insertChatAction() writes it to the same tables/columns the forms
   use, and refreshAfterChat() makes the target tab reload.

   PROVIDES: loadChat, resetChat, sendChat, submitChat,
             validateChatAction, insertChatAction
   ============================================================ */

/* ============ chat state ============ */

/* thread items:
     { role:"user", text }
     { role:"assistant", text, typing?, error? }
     { role:"assistant", text, action, actionError?, status:"pending"|"saved"|"cancelled",
       saving?, savedText?, savedView? } */
const chat = { thread: [], busy: false, rec: null, voiceBusy: false, voiceStarting: false };

/* flow -> tab label, target screen, and the permission that allows adding it */
const CHAT_FLOWS = {
  expense:  { label: "Expense",     view: "expenses",  perm: () => can("expenses", "write") },
  zakat:    { label: "Zakat",       view: "zakat",     perm: () => can("zakat", "write") },
  cashin:   { label: "Cash in",     view: "cashin",    perm: () => can("cashin", "write") },
  payable:  { label: "To pay",      view: "payables",  perm: () => can("payables", "write") },
  loan:     { label: "Loan",        view: "loans",     perm: () => can("loans", "write") },
  purchase: { label: "Purchase",    view: "purchases", perm: () => can("purchases", "write") },
  sale:     { label: "Sale",        view: "sales",     perm: () => can("sales", "write") },
  payment:  { label: "Payment",     view: "payments",  perm: () => canAny(["sales", "receivables", "payables", "purchases", "loans"], "write") },
};

/* a payment may only touch a target whose flow this person can write */
const CHAT_PAY_PERM = {
  sale:     () => canAny(["sales", "receivables"], "write"),
  loan:     () => can("loans", "write"),
  payable:  () => can("payables", "write"),
  purchase: () => canAny(["purchases", "payables"], "write"),
};

const CHAT_PAY_LABEL = { sale: "sale", loan: "loan", payable: "owe entry", purchase: "purchase" };

/* suggestion chips shown under the thread (only the allowed flows) */
const CHAT_SUGGESTIONS = [
  { flow: "loan",     text: "Gave 5 lac to Rauf as a loan today" },
  { flow: "loan",     text: "آج رؤف کو 5 لاکھ قرض دیے" },
  { flow: "expense",  text: "Spent 3,500 on tea and snacks" },
  { flow: "cashin",   text: "Received 50k from Ahmed for a repair" },
  { flow: "purchase", text: "Bought 10 printers from Ali for 2 lac, paid 1 lac cash" },
  { flow: "sale",     text: "Sold a Logiq to Bilal for 6 lac, 2 lac cash, 4 lac on credit" },
  { flow: "payment",  text: "Received 50k from Ahmed" },
  { flow: "zakat",    text: "Gave 10k zakat today" },
];

/* Which flows may this user add through chat? */
function chatAllowedFlows() {
  return Object.keys(CHAT_FLOWS).filter((f) => CHAT_FLOWS[f].perm());
}

/* ============ tiny helpers ============ */

const chatText = (v, max = 300) =>
  String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

const chatAmount = (v) => {
  if (v === "" || v === null || v === undefined) return NaN;
  if (typeof v === "number") return Number.isFinite(v) ? round2(v) : NaN;
  const n = parseAmount(v);
  return Number.isNaN(n) ? NaN : round2(n);
};
const chatOptAmount = (v) => (v === "" || v === null || v === undefined ? 0 : chatAmount(v));

function chatDate(v) {
  const s = String(v || "").trim().toLowerCase();
  if (s === "today") return todayISO();
  if (s === "yesterday" || s === "tomorrow") {
    const d = new Date();
    d.setDate(d.getDate() + (s === "tomorrow" ? 1 : -1));
    return isoOf(d);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return "";
  const d = new Date(s + "T12:00:00");
  return Number.isNaN(d.getTime()) || isoOf(d) !== s ? "" : s;
}

function chatMethod(v, allowOther = false) {
  const m = String(v || "").toLowerCase();
  if (m === "bank") return "bank";
  if (allowOther && m === "other") return "other";
  return "cash";
}

/* ============ rendering ============ */

/* Called by switchView("chat"). Draws the thread and focuses the composer.
   async so switchView's loaders[view]().catch(...) has a promise to catch. */
async function loadChat() {
  renderChat();
  const input = $("#chat-input");
  if (input && !input.value) setTimeout(() => input.focus(), 60);
}

/* Logout wipes the thread (no previous person's names/amounts stay on screen). */
function resetChat() {
  if (chat.rec) cancelChatRecording();
  chat.thread.forEach((m) => {
    if (m.audioUrl) { try { URL.revokeObjectURL(m.audioUrl); } catch { /* ignore */ } }
  });
  chat.thread = [];
  chat.busy = false;
  chat.voiceBusy = false;
  chat.voiceStarting = false;
  if ($("#chat-log")) renderChat();
}

function chatWelcomeHtml() {
  return "";
}

function renderChat() {
  const log = $("#chat-log");
  if (!log) return;

  if (!chat.thread.length) {
    log.innerHTML = chatWelcomeHtml();
  } else {
    log.innerHTML = chat.thread.map((item, i) => chatBubble(item, i)).join("");
  }

  /* preview card buttons */
  $$("#chat-log [data-chat-save]").forEach((btn) => {
    btn.addEventListener("click", () => saveChatEntry(Number(btn.dataset.chatSave)));
  });
  $$("#chat-log [data-chat-cancel]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const item = chat.thread[Number(btn.dataset.chatCancel)];
      if (!item) return;
      item.status = "cancelled";
      renderChat();
    });
  });
  $$("#chat-log [data-chat-open]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.chatOpen));
  });
  $$("#chat-log [data-chat-q-opt]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const item = chat.thread[Number(btn.dataset.chatQItem)];
      if (!item || !item.questions || item.qSent || chat.busy) return;
      const qi = Number(btn.dataset.chatQIndex);
      if (!item.qSelected) item.qSelected = [];
      item.qSelected[qi] = Number(btn.dataset.chatQOpt);
      renderChat();
    });
  });
  $$("#chat-log [data-chat-q-send]").forEach((btn) => {
    btn.addEventListener("click", () => submitChatAnswers(Number(btn.dataset.chatQSend)));
  });

  renderChatSuggestions();
  updateChatSend();
  log.scrollTop = log.scrollHeight;
}

function renderChatSuggestions() {
  const el = $("#chat-suggestions");
  if (!el) return;
  const allowed = chatAllowedFlows();
  el.innerHTML = CHAT_SUGGESTIONS
    .filter((s) => allowed.includes(s.flow))
    .map((s) => `<button type="button" class="chat-chip" data-chat-suggestion="${esc(s.text)}">${esc(s.text)}</button>`)
    .join("");
}

function chatBubble(item, i) {
  if (item.role === "user") {
    if (item.voice) {
      const transcript = item.text && item.text !== "🎤 Voice message"
        ? `<div class="chat-voice-text" dir="auto">${esc(item.text)}</div>` : "";
      return `<div class="chat-msg chat-msg-user">
        <div class="chat-bubble chat-bubble-voice">
          <div class="chat-voice-head"><span>🎤</span><span>Voice message${item.duration ? ` · ${item.duration}s` : ""}</span></div>
          ${item.audioUrl ? `<audio controls preload="metadata" src="${esc(item.audioUrl)}"></audio>` : ""}
          ${transcript}
        </div>
      </div>`;
    }
    return `<div class="chat-msg chat-msg-user">
      <div class="chat-bubble" dir="auto">${esc(item.text)}</div>
    </div>`;
  }

  if (item.typing) {
    return `<div class="chat-msg chat-msg-ai">
      <div class="chat-avatar">AI</div>
      <div class="chat-bubble chat-typing" aria-label="Thinking">
        <span></span><span></span><span></span>
      </div>
    </div>`;
  }

  const errorCls = item.error ? " chat-msg-error" : "";
  return `<div class="chat-msg chat-msg-ai${errorCls}">
    <div class="chat-avatar">AI</div>
    <div class="chat-bubble">
      <div class="chat-text" dir="auto">${esc(item.text)}</div>
      ${item.action ? chatEntryCard(item, i) : ""}
      ${item.actionError ? `<div class="chat-entry-error">${esc(item.actionError)}</div>` : ""}
      ${item.questions ? chatQuestionsHtml(item, i) : ""}
    </div>
  </div>`;
}

function chatQuestionsHtml(item, i) {
  if (!item.questions || !item.questions.length) return "";
  const selected = item.qSelected || [];
  const allChosen = item.questions.every((q, qi) => selected[qi] !== undefined);
  const blocks = item.questions.map((q, qi) => `<div class="chat-q">
      <div class="chat-q-text" dir="auto">${esc(q.question)}</div>
      <div class="chat-q-opts">
        ${q.options.map((opt, oi) => `<button type="button" class="chat-q-opt${selected[qi] === oi ? " selected" : ""}" data-chat-q-item="${i}" data-chat-q-index="${qi}" data-chat-q-opt="${oi}" ${item.qSent ? "disabled" : ""} dir="auto">${esc(opt)}</button>`).join("")}
      </div>
    </div>`).join("");
  return `<div class="chat-questions">
    ${blocks}
    ${item.qSent ? "" : `<button type="button" class="btn btn-primary btn-sm chat-q-send" data-chat-q-send="${i}" ${allChosen ? "" : "disabled"}>Send</button>`}
  </div>`;
}

function chatEntryCard(item, i) {
  const a = item.action;
  const meta = CHAT_FLOWS[a.flow];
  if (!meta) return "";
  const saved = item.status === "saved";
  const cancelled = item.status === "cancelled";
  const amount = chatActionAmount(a);

  return `<div class="chat-entry${cancelled ? " chat-entry-off" : ""}">
    <div class="chat-entry-head">
      <span class="chat-tag">${cancelled ? "Cancelled" : saved ? "Saved" : "New " + meta.label.toLowerCase()}</span>
      <span class="chat-entry-amount">${money(amount)}</span>
    </div>
    <div class="chat-entry-rows">${chatEntryRows(a)}</div>
    ${a.flow === "payment" ? `<div class="chat-entry-note">Oldest open ${CHAT_PAY_LABEL[a.target]} first.</div>` : ""}
    ${saved
      ? `<div class="chat-entry-saved">✓ ${esc(item.savedText || "Saved")}</div>
         <div class="chat-entry-actions">
           <button type="button" class="btn btn-ghost btn-sm" data-chat-open="${meta.view}">Open ${esc(meta.label)}</button>
         </div>`
      : cancelled
        ? `<div class="chat-entry-saved">Nothing was saved.</div>`
        : `<div class="chat-entry-actions">
             <button type="button" class="btn btn-primary btn-sm" data-chat-save="${i}" ${item.saving ? "disabled" : ""}>${item.saving ? "Saving…" : "Save"}</button>
             <button type="button" class="btn btn-ghost btn-sm" data-chat-cancel="${i}" ${item.saving ? "disabled" : ""}>Cancel</button>
           </div>`}
  </div>`;
}

/* The amount shown at the top-right of a preview card. */
function chatActionAmount(a) {
  if (a.flow === "sale") return num(a.total);
  return num(a.amount);
}

function chatRow(label, value) {
  if (value === "" || value === null || value === undefined) return "";
  return `<div class="chat-entry-row"><span>${esc(label)}</span><b>${value}</b></div>`;
}

function chatEntryRows(a) {
  const rows = [];
  rows.push(chatRow("Date", esc(fmtDate(a.date))));
  if (a.flow === "expense") {
    rows.push(chatRow("Paid to", esc(a.payee)));
    rows.push(chatRow("For", esc(a.title)));
    rows.push(chatRow("Notes", esc(a.notes)));
  } else if (a.flow === "zakat") {
    rows.push(chatRow("Notes", esc(a.notes)));
  } else if (a.flow === "cashin") {
    rows.push(chatRow("From", esc(a.from_name)));
    rows.push(chatRow("Reason", esc(a.reason)));
    rows.push(chatRow("Notes", esc(a.notes)));
  } else if (a.flow === "payable") {
    rows.push(chatRow("Owe to", esc(a.party)));
    rows.push(chatRow("Due", a.due_date ? esc(fmtDate(a.due_date)) : ""));
    rows.push(chatRow("Notes", esc(a.notes)));
  } else if (a.flow === "loan") {
    rows.push(chatRow("Given to", esc(a.person)));
    rows.push(chatRow("Back by", a.due_date ? esc(fmtDate(a.due_date)) : ""));
    (a.parts || []).forEach((p, n) => {
      rows.push(chatRow(`Part ${n + 1}`, `${esc(fmtDate(p.date))} · ${money(p.amount)} · ${esc(p.method)}`));
    });
    rows.push(chatRow("Notes", esc(a.notes)));
  } else if (a.flow === "purchase") {
    const paid = round2(num(a.cash) + num(a.bank));
    const left = round2(num(a.amount) - paid);
    rows.push(chatRow("Bought", esc(a.title)));
    rows.push(chatRow("Supplier", esc(a.supplier)));
    rows.push(chatRow("Paid now", money(paid)));
    if (left > 0.009) rows.push(chatRow("Left to pay", money(left)));
    rows.push(chatRow("Due", a.due_date ? esc(fmtDate(a.due_date)) : ""));
    rows.push(chatRow("Notes", esc(a.notes)));
  } else if (a.flow === "sale") {
    const paid = round2(num(a.cash) + num(a.bank) + num(a.adjustment));
    const left = round2(num(a.total) - paid);
    rows.push(chatRow("Customer", esc(a.customer)));
    rows.push(chatRow("Sold through", esc(srcName(a.source))));
    if (a.salesman) rows.push(chatRow("Salesman", esc(a.salesman)));
    if (a.dealer) rows.push(chatRow("Dealer", esc(a.dealer)));
    if (a.reference) rows.push(chatRow("Reference", esc(a.reference)));
    rows.push(chatRow("Items", esc(a.items)));
    rows.push(chatRow("Total", money(a.total)));
    rows.push(chatRow("Paid now", money(paid)));
    if (left > 0.009) rows.push(chatRow("Left to receive", money(left)));
    if (a.installments) rows.push(chatRow("Installments", `${a.installments.count} monthly · first ${esc(fmtDate(a.installments.first_due))}`));
    rows.push(chatRow("Notes", esc(a.notes)));
  } else if (a.flow === "payment") {
    rows.push(chatRow("Person", esc(a.person)));
    rows.push(chatRow("For", esc(CHAT_PAY_LABEL[a.target])));
    rows.push(chatRow("Method", esc(srcName(a.method))));
    rows.push(chatRow("Given by", esc(a.payer)));
    rows.push(chatRow("Notes", esc(a.notes)));
  }
  return rows.filter(Boolean).join("");
}

function updateChatSend() {
  const btn = $("#chat-send-btn");
  if (!btn) return;
  const recording = !!chat.rec;
  const locked = chat.busy || chat.voiceBusy || chat.voiceStarting;
  btn.disabled = locked || recording;
  btn.textContent = chat.busy ? "…" : "Send";

  const mic = $("#chat-mic-btn");
  const cancel = $("#chat-rec-cancel");
  const composer = $("#chat-form");
  if (mic) {
    mic.hidden = !chatVoiceSupported();
    mic.disabled = locked;
    mic.classList.toggle("recording", recording);
    mic.setAttribute("aria-pressed", recording ? "true" : "false");
    mic.textContent = recording ? "⏹" : "🎤";
    mic.title = recording ? "Stop and send voice message" : "Record a voice message";
    mic.setAttribute("aria-label", mic.title);
  }
  if (cancel) cancel.hidden = !recording;
  if (composer) composer.classList.toggle("recording", recording);
  const input = $("#chat-input");
  if (input) input.disabled = recording;

  const hint = $("#chat-hint");
  if (hint) {
    if (recording) {
      hint.hidden = false;
      hint.textContent = `● ${chatRecClock()} · ⏹ send · ✕ cancel`;
    } else {
      hint.hidden = true;
      hint.textContent = "";
    }
  }
}

/* ============ talking to the API ============ */

/* Called by the form's submit event (main.js). */
function submitChat(e) {
  if (e) e.preventDefault();
  if (chat.rec || chat.voiceBusy || chat.voiceStarting) return;
  const input = $("#chat-input");
  const text = input?.value.trim() || "";
  if (!text || chat.busy) return;
  input.value = "";
  input.style.height = "auto";
  sendChat(text);
}

async function sendChat(input) {
  const allowed = chatAllowedFlows();
  if (!allowed.length) return toast("You don't have permission to add entries.", true);
  if (chat.busy) return;

  const userItem = typeof input === "string"
    ? { role: "user", text: input }
    : { role: "user", ...input };
  chat.thread.push(userItem);
  chat.thread.push({ role: "assistant", text: "", typing: true });
  chat.busy = true;
  renderChat();

  try {
    const { data } = await sb.auth.getSession();
    const token = data?.session?.access_token;
    if (!token) throw new Error("Please sign in again.");

    const list = chat.thread
      .filter((m) => !m.typing && (m.text || m.audio || m.voice))
      .slice(-12);
    const history = list.map((m, i) => {
      const out = { role: m.role, content: m.apiContent || m.text || "" };
      /* base64 audio is only sent with the newest message; older voice
         messages already carry their transcript as text */
      if (m.audio && i === list.length - 1) out.audio = m.audio;
      return out;
    });

    const res = await fetch("/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
      },
      body: JSON.stringify({
        today: todayISO(),
        weekday: new Date().toLocaleDateString("en-GB", { weekday: "long" }),
        allowedFlows: allowed,
        messages: history,
      }),
    });

    let payload = null;
    try { payload = await res.json(); } catch { /* non-JSON (static host) */ }
    if (!res.ok) {
      throw new Error(payload?.error || (res.status === 404
        ? "Chat needs the API endpoint — run `npm start` or deploy on Vercel."
        : "The assistant is unavailable right now."));
    }
    if (!payload) throw new Error("Chat needs the API endpoint — run `npm start` or deploy on Vercel.");

    chat.thread.pop();   /* remove the typing bubble */

    if (userItem.voice) {
      userItem.text = chatText(payload.transcript, 1000) || "🎤 Voice message";
      userItem.audio = null;   /* keep only the transcript for later turns */
    }

    const reply = chatText(payload.reply, 1200) ||
      "I couldn't read that. Try again with the person, amount and what it was for.";

    let action = null, actionError = "";
    if (payload.action) {
      const checked = validateChatAction(payload.action, allowed);
      if (checked.ok) action = checked.action;
      else actionError = checked.error;
    }
    const questions = action ? null : validateChatQuestions(payload.questions);

    chat.thread.push({
      role: "assistant",
      text: reply,
      action,
      actionError,
      questions,
      qSelected: [],
      qSent: false,
      status: "pending",
    });
  } catch (err) {
    chat.thread.pop();
    if (userItem.voice) {
      if (!userItem.text) userItem.text = "🎤 Voice message";
      userItem.audio = null;
    }
    chat.thread.push({ role: "assistant", text: err.message || "Something went wrong.", error: true });
  } finally {
    chat.busy = false;
    renderChat();
  }
}

/* Sends the picked MCQ options as the user's next message. The bubble shows
   the short picks ("50k · Loan"); the API gets the full question + answer. */
function submitChatAnswers(i) {
  const item = chat.thread[i];
  if (!item || !item.questions || item.qSent || chat.busy) return;
  const selected = item.qSelected || [];
  if (!item.questions.every((q, qi) => selected[qi] !== undefined)) return;
  const answers = item.questions.map((q, qi) => q.options[selected[qi]]);
  const apiContent = item.questions
    .map((q, qi) => `Q: ${q.question}\nA: ${q.options[selected[qi]]}`)
    .join("\n");
  item.qSent = true;
  renderChat();
  sendChat({ text: answers.join(" · "), apiContent });
}

/* ============ voice messages ============ */

/* Voice needs MediaRecorder + a microphone (secure context: HTTPS or localhost).
   The recording is converted to 16 kHz mono WAV in the browser, which Gemini
   accepts directly — no separate speech-to-text service or extra key. */
const CHAT_REC_MAX_MS = 60000;

function chatVoiceSupported() {
  return !!(window.MediaRecorder && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
}

function chatRecClock() {
  const rec = chat.rec;
  if (!rec) return "0:00";
  const s = Math.max(0, Math.floor((Date.now() - rec.startedAt) / 1000));
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}

async function toggleChatRecording() {
  if (chat.rec) return stopChatRecording(true);
  await startChatRecording();
}

async function startChatRecording() {
  if (chat.busy || chat.voiceBusy || chat.rec || chat.voiceStarting) return;
  if (!chatAllowedFlows().length) return toast("You don't have permission to add entries.", true);
  if (!chatVoiceSupported()) {
    return toast("Voice messages aren't supported in this browser. Please type instead.", true);
  }
  if (!window.isSecureContext) {
    return toast("Voice messages need HTTPS (or localhost). Open the deployed site to record.", true);
  }

  chat.voiceStarting = true;
  updateChatSend();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    });
  } catch (err) {
    chat.voiceStarting = false;
    updateChatSend();
    const msg = err?.name === "NotAllowedError" || err?.name === "SecurityError"
      ? "Microphone permission was blocked. Allow it in your browser settings and try again."
      : err?.name === "NotFoundError"
        ? "No microphone was found on this device."
        : "Could not start recording — check your microphone.";
    return toast(msg, true);
  }

  const types = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus", "audio/mpeg"];
  let mimeType = "";
  for (const t of types) {
    try {
      if (!MediaRecorder.isTypeSupported || MediaRecorder.isTypeSupported(t)) { mimeType = t; break; }
    } catch { /* try the next type */ }
  }

  let recorder;
  try {
    recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
  } catch {
    try { recorder = new MediaRecorder(stream); }
    catch {
      stream.getTracks().forEach((t) => t.stop());
      chat.voiceStarting = false;
      updateChatSend();
      return toast("Could not start recording in this browser.", true);
    }
  }

  const rec = {
    recorder,
    stream,
    chunks: [],
    mimeType: recorder.mimeType || mimeType || "audio/webm",
    startedAt: Date.now(),
    timer: null,
    cancelled: false,
  };
  chat.voiceStarting = false;
  chat.rec = rec;

  recorder.ondataavailable = (e) => { if (e.data && e.data.size) rec.chunks.push(e.data); };
  recorder.onerror = () => {
    toast("Recording failed. Try again.", true);
    cancelChatRecording();
  };
  recorder.onstop = () => {
    const duration = Date.now() - rec.startedAt;
    clearInterval(rec.timer);
    try { rec.stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    if (chat.rec === rec) chat.rec = null;
    if (rec.cancelled) { updateChatSend(); return; }

    const blob = new Blob(rec.chunks, { type: rec.mimeType });
    if (!blob.size || duration < 400) {
      updateChatSend();
      toast("That was too short — tap 🎤 and speak a little longer.", true);
      return;
    }
    handleChatVoiceBlob(blob, duration);
  };

  try {
    recorder.start();
  } catch {
    chat.rec = null;
    chat.voiceStarting = false;
    stream.getTracks().forEach((t) => t.stop());
    updateChatSend();
    return toast("Could not start recording in this browser.", true);
  }
  rec.timer = setInterval(() => {
    if (chat.rec !== rec) return;
    if (Date.now() - rec.startedAt >= CHAT_REC_MAX_MS) { stopChatRecording(true); return; }
    updateChatSend();
  }, 250);
  updateChatSend();
}

function stopChatRecording(send = true) {
  const rec = chat.rec;
  if (!rec) return;
  if (!send) rec.cancelled = true;
  try {
    if (rec.recorder.state !== "inactive") {
      rec.recorder.stop();
      return;
    }
  } catch { /* fall through and clean up */ }
  clearInterval(rec.timer);
  try { rec.stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
  if (chat.rec === rec) chat.rec = null;
  updateChatSend();
}

function cancelChatRecording() {
  const rec = chat.rec;
  if (!rec) return;
  rec.cancelled = true;
  try {
    if (rec.recorder.state !== "inactive") rec.recorder.stop();
  } catch { /* ignore */ }
  clearInterval(rec.timer);
  try { rec.stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
  if (chat.rec === rec) chat.rec = null;
  updateChatSend();
  const input = $("#chat-input");
  if (input) input.focus();
}

/* Converts the recorded blob to a short base64 WAV, then sends it to the AI. */
async function handleChatVoiceBlob(blob, durationMs) {
  chat.voiceBusy = true;
  updateChatSend();
  try {
    const audio = await chatBlobToAudio(blob);
    const audioUrl = URL.createObjectURL(blob);
    await sendChat({
      voice: true,
      text: "",
      audioUrl,
      audio,
      duration: Math.max(1, Math.round(durationMs / 1000)),
    });
  } catch (err) {
    toast(err?.message || "Could not prepare the voice message.", true);
  } finally {
    chat.voiceBusy = false;
    updateChatSend();
  }
}

async function chatBlobToAudio(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx) {
      const ctx = new Ctx();
      try {
        const buffer = bytes.buffer.slice(0);
        const decoded = await new Promise((resolve, reject) => {
          let p;
          try { p = ctx.decodeAudioData(buffer, resolve, reject); }
          catch (e) { reject(e); return; }
          if (p && typeof p.then === "function") p.then(resolve, reject);
        });
        if (decoded && decoded.length) {
          const wav = chatEncodeWav(decoded, 16000);
          return { mimeType: "audio/wav", data: chatBytesToBase64(wav) };
        }
      } finally {
        try { ctx.close(); } catch { /* ignore */ }
      }
    }
  } catch { /* fall back to the original recording format */ }
  return {
    mimeType: (blob.type || "audio/webm").split(";")[0].trim(),
    data: chatBytesToBase64(bytes),
  };
}

/* Mixes to mono, resamples to 16 kHz and writes a 16-bit PCM WAV. */
function chatEncodeWav(audioBuffer, targetRate = 16000) {
  const ch = Math.max(1, audioBuffer.numberOfChannels || 1);
  const len = audioBuffer.length || 0;
  const srcRate = audioBuffer.sampleRate || targetRate;
  const ratio = srcRate / targetRate;
  const outLen = Math.max(1, Math.round(len / ratio));
  const channels = [];
  for (let c = 0; c < ch; c++) channels.push(audioBuffer.getChannelData(c));

  const out = new ArrayBuffer(44 + outLen * 2);
  const view = new DataView(out);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + outLen * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);          /* PCM */
  view.setUint16(22, 1, true);          /* mono */
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, outLen * 2, true);

  let off = 44;
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, len - 1);
    const frac = pos - i0;
    let v = 0;
    for (let c = 0; c < ch; c++) {
      const data = channels[c];
      v += (data[i0] || 0) * (1 - frac) + (data[i1] || 0) * frac;
    }
    v = Math.max(-1, Math.min(1, v / ch));
    view.setInt16(off, v < 0 ? v * 0x8000 : v * 0x7fff, true);
    off += 2;
  }
  return new Uint8Array(out);
}

function chatBytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/* ============ validation (the safety net before saving) ============ */

/* Short multiple-choice follow-up questions from the AI ("50k or Rs 50?",
   "Loan or expense?"). Returns null when there is nothing usable. */
function validateChatQuestions(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const q of raw.slice(0, 3)) {
    if (!q || typeof q !== "object") continue;
    const question = chatText(q.question || q.q || q.text, 240);
    const source = Array.isArray(q.options) ? q.options : (Array.isArray(q.choices) ? q.choices : []);
    const opts = source
      .map((o) => chatText(o && typeof o === "object" ? (o.label || o.text || o.value) : o, 80))
      .filter(Boolean);
    const unique = [...new Set(opts)].slice(0, 6);
    if (question && unique.length >= 2) out.push({ question, options: unique });
  }
  return out.length ? out : null;
}

/* Checks one model action against the allowed flows and the same rules the
   normal forms use. Returns {ok:true, action} or {ok:false, error}. */
function validateChatAction(raw, allowed = chatAllowedFlows()) {
  try {
    if (!raw || typeof raw !== "object") throw new Error("The assistant did not prepare an entry.");
    const flow = String(raw.flow || "");
    if (!allowed.includes(flow) || !CHAT_FLOWS[flow]) {
      throw new Error("This account can't add that kind of entry.");
    }

    const bad = (m) => { throw new Error(m); };
    /* models sometimes rename a field (e.g. paid_to instead of payee) */
    const pick = (...keys) => {
      for (const k of keys) {
        const v = raw[k];
        if (v !== undefined && v !== null && v !== "") return v;
      }
      return undefined;
    };
    const date = raw.date ? chatDate(raw.date) : todayISO();
    if (!date) bad("I couldn't read the date. Try “today”, “yesterday” or a date like 2026-12-22.");
    const optDate = (v) => {
      if (!v) return null;
      const d = chatDate(v);
      if (!d) bad("I couldn't read the due date.");
      return d;
    };

    if (flow === "expense") {
      const payee = chatText(pick("payee", "paid_to", "to", "person", "name"), 120);
      const title = chatText(pick("title", "for", "description", "reason"), 200);
      const amount = chatAmount(pick("amount", "total", "cost"));
      if (!payee) bad("Who was the money paid to?");
      if (!title) bad("What was the expense for?");
      if (Number.isNaN(amount) || amount <= 0) bad("How much was spent?");
      return { ok: true, action: { flow, date, payee, title, amount, notes: chatText(raw.notes) } };
    }

    if (flow === "zakat") {
      const amount = chatAmount(pick("amount", "total"));
      if (Number.isNaN(amount) || amount <= 0) bad("How much zakat was given?");
      return { ok: true, action: { flow, date, amount, notes: chatText(raw.notes) } };
    }

    if (flow === "cashin") {
      const from_name = chatText(pick("from_name", "from", "person", "name"), 120);
      const amount = chatAmount(pick("amount", "total"));
      if (!from_name) bad("Who did the cash come from?");
      if (Number.isNaN(amount) || amount <= 0) bad("How much cash was received?");
      return { ok: true, action: { flow, date, from_name, amount, reason: chatText(pick("reason", "for", "description")), notes: chatText(raw.notes) } };
    }

    if (flow === "payable") {
      const party = chatText(pick("party", "person", "supplier", "name", "to"), 120);
      const amount = chatAmount(pick("amount", "total"));
      if (!party) bad("Who do we owe?");
      if (Number.isNaN(amount) || amount <= 0) bad("How much do we owe?");
      return { ok: true, action: { flow, date, party, amount, due_date: optDate(raw.due_date), notes: chatText(raw.notes) } };
    }

    if (flow === "loan") {
      const person = chatText(pick("person", "name", "to"), 120);
      if (!person) bad("Who did you give the money to?");
      const parts = Array.isArray(raw.parts)
        ? raw.parts.map((p) => {
            const pd = p?.date ? chatDate(p.date) : date;
            const pa = chatAmount(p?.amount);
            if (!pd) bad("I couldn't read a part's date.");
            if (Number.isNaN(pa) || pa <= 0) bad("Each part needs an amount.");
            return {
              date: pd,
              amount: pa,
              method: chatMethod(p?.method, true),
              notes: chatText(p?.notes),
            };
          })
        : [];
      let amount = chatAmount(pick("amount", "total"));
      if (parts.length) amount = round2(parts.reduce((s, p) => s + p.amount, 0));
      if (Number.isNaN(amount) || amount <= 0) bad("How much was given?");
      const due_date = optDate(raw.due_date);
      if (due_date && due_date < date) bad("The “back by” date is before the day the money was given.");
      return { ok: true, action: { flow, date, person, amount, due_date, notes: chatText(raw.notes), parts } };
    }

    if (flow === "purchase") {
      const rawItems = pick("title", "items", "item", "description", "what");
      const title = chatText(Array.isArray(rawItems) ? rawItems.join(" · ") : rawItems, 400);
      const amount = chatAmount(pick("amount", "total", "cost"));
      const cash = chatOptAmount(pick("cash", "cash_amount"));
      const bank = chatOptAmount(pick("bank", "bank_amount"));
      if (!title) bad("What was bought?");
      if (Number.isNaN(amount) || amount <= 0) bad("How much did it cost?");
      if ([cash, bank].some(Number.isNaN)) bad(AMOUNT_HINT);
      if (cash + bank > amount + 0.009) bad("The paid amount can't be more than the total purchase.");
      return {
        ok: true,
        action: {
          flow, date,
          title,
          supplier: chatText(pick("supplier", "from", "party", "seller"), 120),
          amount,
          cash: round2(cash),
          bank: round2(bank),
          due_date: optDate(raw.due_date),
          notes: chatText(raw.notes),
          mode: String(raw.mode || "").toLowerCase() === "local" ? "local" : "batch",
        },
      };
    }

    if (flow === "sale") {
      const customer = chatText(pick("customer", "customer_name", "name", "person"), 120);
      const total = chatAmount(pick("total", "total_amount", "amount"));
      const cash = chatOptAmount(pick("cash", "cash_amount"));
      const bank = chatOptAmount(pick("bank", "bank_amount"));
      const adjustment = chatOptAmount(pick("adjustment", "adjustment_amount"));
      let source = String(raw.source || "office").toLowerCase();
      if (!["office", "dealer", "salesman", "reference"].includes(source)) source = "office";
      const salesman = chatText(pick("salesman", "salesman_name"), 120);
      const dealer = chatText(pick("dealer", "dealer_name"), 120);
      const reference = chatText(pick("reference", "reference_name"), 120);
      if (!customer) bad("Who was the sale to?");
      if (Number.isNaN(total) || total <= 0) bad("What was the total sale amount?");
      if ([cash, bank, adjustment].some(Number.isNaN)) bad(AMOUNT_HINT);
      if (cash + bank + adjustment > total + 0.009) bad("The paid amount can't be more than the total sale.");
      if (source === "salesman" && !salesman) bad("Which salesman made the sale?");
      if (source === "reference" && !reference) bad("Who referred the sale?");

      let installments = null;
      if (raw.installments && typeof raw.installments === "object") {
        const count = parseInt(raw.installments.count, 10) || 0;
        const firstRaw = raw.installments.first_due || raw.installments.first || raw.installments.first_date;
        /* ignore an empty {count:0} the model sometimes adds to plain sales */
        if (count || firstRaw) {
          const first_due = chatDate(firstRaw);
          const financed = round2(total - cash - bank - adjustment);
          if (count < 1 || count > 120) bad("How many installments?");
          if (!first_due) bad("When is the first installment due?");
          if (financed <= 0) bad("There is nothing left to split into installments.");
          installments = { count, first_due };
        }
      }

      const rawItems = pick("items", "item_description", "description", "item");
      const items = Array.isArray(rawItems)
        ? rawItems.map((x) => chatText(x, 120)).filter(Boolean).join(" · ")
        : chatText(rawItems, 500);

      return {
        ok: true,
        action: {
          flow, date, customer, source,
          salesman: source === "salesman" ? salesman : "",
          dealer: source === "dealer" ? dealer : "",
          reference: source === "reference" ? reference : "",
          items,
          total,
          cash: round2(cash),
          bank: round2(bank),
          adjustment: round2(adjustment),
          adjustment_method: adjustment > 0 ? chatMethod(raw.adjustment_method) : null,
          adjustment_item: adjustment > 0 ? chatText(raw.adjustment_item, 160) : "",
          notes: chatText(raw.notes),
          installments,
        },
      };
    }

    if (flow === "payment") {
      const amount = chatAmount(pick("amount", "total"));
      const person = chatText(pick("person", "name", "party", "customer", "from"), 120);
      const target = String(raw.target || "").toLowerCase();
      if (Number.isNaN(amount) || amount <= 0) bad("How much was paid?");
      if (!person) bad("Who was the payment from / to?");
      if (!CHAT_PAY_PERM[target]) bad("Was this for a sale, loan, owe entry or purchase?");
      if (!CHAT_PAY_PERM[target]()) bad("This account can't record that kind of payment.");
      return {
        ok: true,
        action: {
          flow, date, amount, person, target,
          method: chatMethod(raw.method),
          payer: chatText(pick("payer", "given_by", "by"), 120),
          notes: chatText(raw.notes),
        },
      };
    }

    bad("The assistant did not prepare an entry.");
  } catch (err) {
    return { ok: false, error: err.message || "I couldn't prepare that entry." };
  }
}

/* ============ saving ============ */

async function saveChatEntry(i) {
  const item = chat.thread[i];
  if (!item?.action || item.status !== "pending" || item.saving) return;
  item.saving = true;
  renderChat();
  busy(true);
  try {
    const result = await insertChatAction(item.action);
    item.status = "saved";
    item.savedText = result.message;
    item.savedView = result.view;
    toast(result.message);
  } catch (err) {
    item.error = false;
    item.actionError = err.message || "Could not save that entry.";
    toast(err.message || "Could not save that entry.", true);
  } finally {
    item.saving = false;
    busy(false);
    renderChat();
  }
}

/* Writes the validated action to the same tables/columns the forms use. */
async function insertChatAction(a) {
  if (!CHAT_FLOWS[a.flow]?.perm()) throw new Error("This account can't add that kind of entry.");

  if (a.flow === "expense") {
    const { error } = await sb.from("expenses").insert({
      entry_date: a.date,
      payee: a.payee,
      title: a.title,
      amount: a.amount,
      notes: a.notes || null,
    });
    if (error) throw error;
    return { message: `Expense added — ${money(a.amount)} to ${a.payee}.`, view: "expenses" };
  }

  if (a.flow === "zakat") {
    const { error } = await sb.from("zakat").insert({
      entry_date: a.date,
      amount: a.amount,
      notes: a.notes || null,
    });
    if (error) throw error;
    return { message: `Zakat added — ${money(a.amount)}.`, view: "zakat" };
  }

  if (a.flow === "cashin") {
    const { error } = await sb.from("cash_ins").insert({
      entry_date: a.date,
      from_name: a.from_name,
      amount: a.amount,
      reason: a.reason || null,
      notes: a.notes || null,
    });
    if (error) throw error;
    return { message: `Cash in recorded — ${money(a.amount)} from ${a.from_name}.`, view: "cashin" };
  }

  if (a.flow === "payable") {
    const { error } = await sb.from("payables").insert({
      entry_date: a.date,
      party: a.party,
      amount: a.amount,
      due_date: a.due_date || null,
      notes: a.notes || null,
    });
    if (error) throw error;
    return { message: `To pay added — ${money(a.amount)} to ${a.party}.`, view: "payables" };
  }

  if (a.flow === "loan") {
    const { data, error } = await sb.from("personal_loans").insert({
      loan_date: a.date,
      person: a.person,
      amount: a.amount,
      due_date: a.due_date || null,
      notes: a.notes || null,
    }).select("id").single();
    if (error) throw error;

    if (a.parts?.length) {
      const rows = a.parts.map((p, n) => ({
        loan_id: data.id,
        part_no: n + 1,
        given_on: p.date,
        amount: p.amount,
        method: p.method || "cash",
        notes: p.notes || null,
      }));
      const { error: pErr } = await sb.from("loan_parts").insert(rows);
      if (pErr) {
        /* don't leave a loan without its parts behind */
        await sb.from("personal_loans").delete().eq("id", data.id);
        throw pErr;
      }
    }
    return { message: `Loan added — ${money(a.amount)} to ${a.person}.`, view: "loans" };
  }

  if (a.flow === "purchase") {
    const { data, error } = await sb.from("purchases").insert({
      entry_date: a.date,
      title: a.title,
      supplier: a.supplier || null,
      amount: a.amount,
      cash_amount: a.cash || 0,
      bank_amount: a.bank || 0,
      due_date: a.due_date || null,
      notes: a.notes || null,
      mode: a.mode || "batch",
    }).select("id").single();
    if (error) throw error;
    return { message: `Purchase added — ${money(a.amount)}.`, view: "purchases" };
  }

  if (a.flow === "sale") {
    const paid = round2(a.cash + a.bank + a.adjustment);
    const financed = round2(a.total - paid);
    const { data, error } = await sb.from("sales").insert({
      sale_date: a.date,
      customer_name: a.customer,
      source: a.source,
      salesman_name: a.salesman || null,
      dealer_name: a.dealer || null,
      reference_name: a.reference || null,
      item_description: a.items || null,
      total_amount: a.total,
      cash_amount: a.cash || 0,
      bank_amount: a.bank || 0,
      adjustment_amount: a.adjustment || 0,
      adjustment_method: a.adjustment_method || null,
      adjustment_item: a.adjustment_item || null,
      loan_amount: 0,
      is_installment: !!a.installments,
      notes: a.notes || null,
    }).select("id").single();
    if (error) throw error;

    if (a.installments) {
      const rows = buildSchedule(financed, a.installments.count, a.installments.first_due).map((r) => ({
        sale_id: data.id,
        installment_no: r.no,
        due_date: r.due,
        amount: r.amount,
      }));
      const { error: iErr } = await sb.from("installments").insert(rows);
      if (iErr) {
        await sb.from("sales").delete().eq("id", data.id);
        throw iErr;
      }
    }
    return { message: `Sale added — ${money(a.total)} to ${a.customer}.`, view: "sales" };
  }

  if (a.flow === "payment") {
    return saveChatPayment(a);
  }

  throw new Error("That kind of entry is not supported.");
}

/* Finds the person's open rows for the payment's target, then splits the
   amount across them OLDEST FIRST (never past each row's own balance). */
async function saveChatPayment(a) {
  if (!CHAT_PAY_PERM[a.target]?.()) throw new Error("This account can't record that kind of payment.");

  const cfg = {
    sale:     { table: "sales",           personCol: "customer_name", dateCol: "sale_date", idCol: "sale_id",     label: "sale" },
    loan:     { table: "personal_loans",  personCol: "person",        dateCol: "loan_date", idCol: "loan_id",     label: "loan" },
    payable:  { table: "payables",        personCol: "party",         dateCol: "entry_date", idCol: "payable_id", label: "owe entry" },
    purchase: { table: "purchases",       personCol: "supplier",      dateCol: "entry_date", idCol: "purchase_id", label: "purchase" },
  }[a.target];
  if (!cfg) throw new Error("Unknown payment target.");

  const escLike = (s) => String(s).replace(/[\\%_]/g, "\\$&");
  const query = async (pattern) => {
    let q = sb.from(cfg.table).select("*")
      .ilike(cfg.personCol, pattern)
      .order(cfg.dateCol, { ascending: true })
      .order("created_at", { ascending: true });
    const { data, error } = await q;
    if (error) throw error;
    return data || [];
  };

  let rows = await query(escLike(a.person));
  if (!rows.length) {
    const loose = await query(`%${escLike(a.person)}%`);
    const names = [...new Set(loose.map((r) => String(r[cfg.personCol] || "")))];
    if (names.length > 1) {
      throw new Error(`I found more than one person matching “${a.person}” (${names.slice(0, 4).join(", ")}). Use the full name.`);
    }
    rows = loose;
  }
  if (!rows.length) {
    throw new Error(`I couldn't find an open ${cfg.label} for “${a.person}”.`);
  }

  const ids = rows.map((r) => r.id);
  const { data: pays, error: pErr } = await sb.from("payments")
    .select(`${cfg.idCol}, amount`)
    .in(cfg.idCol, ids);
  if (pErr) throw pErr;
  const paid = {};
  for (const p of pays || []) paid[p[cfg.idCol]] = (paid[p[cfg.idCol]] || 0) + num(p.amount);

  const balanceOf = (r) => {
    if (a.target === "sale") {
      return round2(num(r.total_amount) - num(r.cash_amount) - num(r.bank_amount)
        - num(r.adjustment_amount) - num(r.loan_amount) - (paid[r.id] || 0));
    }
    if (a.target === "purchase") {
      return round2(num(r.amount) - num(r.cash_amount) - num(r.bank_amount) - (paid[r.id] || 0));
    }
    return round2(num(r.amount) - (paid[r.id] || 0));
  };

  const open = rows
    .filter((r) => (a.target === "loan" ? !r.returned_at : true))
    .map((r) => ({ row: r, left: Math.max(balanceOf(r), 0) }))
    .filter((x) => x.left > 0.009);

  if (!open.length) throw new Error(`There is nothing left to pay for “${a.person}”.`);

  const totalOpen = round2(open.reduce((s, x) => s + x.left, 0));
  if (a.amount > totalOpen + 0.009) {
    throw new Error(`Only ${money(totalOpen)} is still open for “${a.person}”.`);
  }

  let rest = a.amount;
  const allocations = [];
  for (const x of open) {
    if (rest <= 0.009) break;
    const take = round2(Math.min(x.left, rest));
    if (take <= 0) continue;
    allocations.push({ row: x.row, take, left: x.left });
    rest = round2(rest - take);
  }
  if (!allocations.length) throw new Error("Nothing to save — check the amount.");

  const payloads = allocations.map((x) => ({
    paid_at: a.date,
    amount: x.take,
    method: a.method || "cash",
    payer: a.payer || null,
    notes: a.notes || null,
    sale_id: a.target === "sale" ? x.row.id : null,
    loan_id: a.target === "loan" ? x.row.id : null,
    payable_id: a.target === "payable" ? x.row.id : null,
    purchase_id: a.target === "purchase" ? x.row.id : null,
  }));

  const { error } = await sb.from("payments").insert(payloads);
  if (error) throw error;

  /* a loan whose last rupee came back marks itself Returned */
  if (a.target === "loan") {
    const finished = allocations.filter((x) => x.left - x.take <= 0.009).map((x) => x.row.id);
    if (finished.length) {
      const { error: rErr } = await sb.from("personal_loans")
        .update({ returned_at: new Date().toISOString() })
        .in("id", finished)
        .is("returned_at", null);
      if (rErr) toast(rErr.message, true);
    }
  }

  const after = round2(totalOpen - a.amount);
  const split = allocations.length > 1 ? ` across ${allocations.length} entries` : "";
  const message = after <= 0.009
    ? (a.target === "sale" || a.target === "loan"
        ? `Fully received ✓ — nothing left from ${a.person}.`
        : `Fully paid ✓ — nothing left to pay ${a.person}.`)
    : `Payment of ${money(a.amount)} recorded for ${a.person}${split}.`;

  return { message, view: "payments" };
}
