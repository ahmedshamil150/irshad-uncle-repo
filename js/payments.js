/* ============================================================
   payments.js - the payment sheet + the Payments tab
   -----------------------------------------------------------
   One modal for every target: sale, owe entry, purchase, loan, and the
   COMBINED blocks (purchase-group / sale-group — same day + same person
   the user chose to combine), which split one payment across their
   members oldest-first so every individual balance stays right.
   A loan that receives its last rupee is marked Returned automatically.
   The sheet also lists the payment HISTORY of its target (newest first);
   when nothing is left to pay it opens in history-only mode.
   The Payments tab below reads every payment ever recorded and shows it
   in one place (only the target kinds this user may read).
   PROVIDES: openPaymentModal, savePayment, renderPayHistory,
     loadPayments, renderPayments
   ============================================================ */

/* ============ payments ============ */
// Prepares and opens the shared payment sheet for whichever target is receiving money.
// Group targets pass their member ids as `ids` (history + splitting need them).
async function openPaymentModal(type, id, context, max, ids = null) {
  // Remember which modal opened this one, so we can go back to it after saving.
  state.returnTo = $$(".modal").find((m) => !m.hidden)?.id || null;
  state.returnSaleId = type === "sale" ? id : null;
  state.returnLoanId = type === "loan" ? id : null;
  state.payIds = ids;
  // Start from a clean form: today's date, no errors, and the target (type + id) stored in hidden fields.
  $("#payment-form").reset();
  $("#payment-form-error").hidden = true;
  $("#pay-target-type").value = type;
  $("#pay-target-id").value = id;
  $("#pay-context").textContent = context;
  $("#pay-date").value = todayISO();
  state.payMax = max;
  const full = round2(num(max));
  /* pre-fill the whole remaining balance: if he paid everything, just pick cash/bank and Save */
  $("#pay-amount").value = full > 0 ? String(full) : "";
  $("#pay-amount").placeholder = "Up to " + money(max);

  /* nothing left to pay → the entry fields hide and the sheet becomes a
     read-only history of what has already been paid */
  const viewOnly = full <= 0.009;
  $("#payment-fields").hidden = viewOnly;
  $("#pay-save-btn").hidden = viewOnly;

  // Load every payment recorded against this target (newest first) so the
  // history at the bottom of the sheet is ready the moment it opens. A
  // combined block pulls the history of ALL its members together.
  const col = type === "sale" || type === "sale-group" ? "sale_id"
            : type === "payable" ? "payable_id"
            : type === "purchase" || type === "purchase-group" ? "purchase_id" : "loan_id";
  busy(true);
  try {
    const isGroup = (type === "purchase-group" || type === "sale-group" || type === "loan-group") && ids?.length;
    let q = sb.from("payments").select("*");
    q = isGroup ? q.in(col, ids) : q.eq(col, id);
    const { data, error } = await q
      .order("paid_at", { ascending: false })
      .order("created_at", { ascending: false });
    if (error) throw error;
    renderPayHistory(data || []);
  } catch (err) {
    renderPayHistory([]);
    toast(err.message, true);
  } finally {
    busy(false);
  }
  openModal("modal-payment");
}

// Draws the payment history lines: amount + method badge, then the date,
// who handed the money over and any notes underneath.
function renderPayHistory(pays) {
  const total = pays.reduce((s, p) => s + num(p.amount), 0);
  $("#pay-history-label").textContent = pays.length
    ? `History — paid so far ${money(total)}`
    : "History";
  $("#pay-history").innerHTML = pays.length
    ? pays
        .map(
          (p) => `<div class="pay-item">
            <div class="pi-main"><b>${money(p.amount)}</b> <span class="badge badge-${p.method}">${p.method}</span>
              <div class="pi-sub">${fmtDate(p.paid_at)}${p.payer ? " · given by " + esc(p.payer) : ""}${p.notes ? " · " + esc(p.notes) : ""}</div>
            </div>
          </div>`
        )
        .join("")
    : `<div class="empty" style="padding:12px">No payments recorded yet.</div>`;
}

async function savePayment(e) {
  e.preventDefault();
  const errEl = $("#payment-form-error");
  errEl.hidden = true;
  const type = $("#pay-target-type").value;
  const id = $("#pay-target-id").value;
  const amountN = parseAmount($("#pay-amount").value);
  const max = round2(num(state.payMax));
  /* history-only mode (nothing left to pay): Enter must not try to save */
  if (max <= 0.009) { closeModals(); return; }

  // Validate the amount: it must be a real number, above zero, and no more than what is still due.
  if (Number.isNaN(amountN)) { errEl.textContent = AMOUNT_HINT; errEl.hidden = false; return; }
  const amount = round2(amountN);
  if (amount <= 0) { errEl.textContent = "Enter how much was paid."; errEl.hidden = false; return; }
  if (amount > max + 0.009) { errEl.textContent = `That is more than the remaining ${money(max)}.`; errEl.hidden = false; return; }

  /* a COMBINED block pays across all of its entries — split the amount over
     them (oldest first) instead of writing one row. A person's loan heading
     ("loan-group") works the same way: his return pays his oldest open loans first. */
  if (type === "purchase-group" || type === "sale-group" || type === "loan-group") {
    return saveGroupPayment(type, amount, errEl);
  }

  // Build the row to insert: exactly one of the *_id columns is filled in, the others stay null.
  const payload = {
    paid_at: $("#pay-date").value || todayISO(),
    amount,
    method: $("#pay-method").value,
    payer: $("#pay-payer").value.trim() || null,
    notes: $("#pay-notes").value.trim() || null,
    sale_id: type === "sale" ? id : null,
    payable_id: type === "payable" ? id : null,
    purchase_id: type === "purchase" ? id : null,
    loan_id: type === "loan" ? id : null,
  };

  busy(true);
  try {
    // Save the payment - if this fails we jump to catch and the sheet stays open with the error.
    const { error } = await sb.from("payments").insert(payload);
    if (error) throw error;
    closeModals();
    // Work out what is still owed/receivable and toast a message that matches the situation.
    const left = round2(max - amount);
    if (left > 0.009) toast("Payment added");
    else if (type === "sale") toast("Fully paid ✓ — nothing left to receive");
    else if (type === "loan") toast("Fully received ✓ — nothing left to get back");
    else toast("Fully paid ✓ — nothing left to pay");

    /* a loan whose last installment came back is marked Returned by itself */
    if (type === "loan" && left <= 0.009) {
      const { error: rErr } = await sb
        .from("personal_loans")
        .update({ returned_at: new Date().toISOString() })
        .eq("id", id)
        .is("returned_at", null); // ... only stamp it once, never overwrite an existing Returned date
      if (rErr) toast(rErr.message, true);
    }

    // Refresh whichever screen the user came from, so the new payment shows up right away.
    if (type === "sale") {
      openSaleDetail(id);
      if (state.view === "sales") loadSales();
      else if (state.view === "receivables") loadReceivables();
    } else if (type === "loan") {
      openLoanDetail(id);
      loadLoans();
    } else if (type === "purchase") {
      if (state.view === "payables") loadPayables();
      loadPurchases();
    } else {
      loadPayables();
    }
  } catch (err) {
    // Database errors are shown inside the sheet instead of closing it.
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally {
    busy(false);
  }
}

/* A payment against a COMBINED block (purchase-group / sale-group) or a
   person's loan heading (loan-group): split the amount across its members,
   OLDEST FIRST, never past one member's own remaining balance — so the total
   gets paid down while every individual row stays correct. One insert, so the
   split is all-or-nothing. */
async function saveGroupPayment(type, amount, errEl) {
  const isPurchase = type === "purchase-group";
  const isLoan = type === "loan-group";
  const table = isPurchase ? "purchases" : isLoan ? "personal_loans" : "sales";
  const col = isPurchase ? "purchase_id" : isLoan ? "loan_id" : "sale_id";
  const ids = state.payIds || [];
  busy(true);
  try {
    // Fresh member balances + everything already paid against them (the list
    // may have moved on since the sheet opened). For loans only the still-open
    // ones (not marked Returned) take part.
    const memberQuery = isPurchase
      ? sb.from("purchases").select("id, amount, cash_amount, bank_amount")
          .in("id", ids).order("created_at", { ascending: true })
      : isLoan
        ? sb.from("personal_loans").select("id, amount")
            .in("id", ids).is("returned_at", null).order("created_at", { ascending: true })
        : sb.from("sales").select("id, total_amount, cash_amount, bank_amount, adjustment_amount, loan_amount")
            .in("id", ids).order("created_at", { ascending: true });
    const [mR, pR] = await Promise.all([
      memberQuery,
      sb.from("payments").select(`${col}, amount`).in(col, ids),
    ]);
    if (mR.error) throw mR.error;
    if (pR.error) throw pR.error;
    const paid = {};
    for (const p of pR.data || []) if (p[col]) paid[p[col]] = (paid[p[col]] || 0) + num(p.amount);

    const left = (mR.data || []).map((m) => {
      const remain = isLoan
        ? num(m.amount) - (paid[m.id] || 0)
        : isPurchase
          ? num(m.amount) - num(m.cash_amount) - num(m.bank_amount) - (paid[m.id] || 0)
          : num(m.total_amount) - num(m.cash_amount) - num(m.bank_amount)
            - num(m.adjustment_amount) - num(m.loan_amount) - (paid[m.id] || 0);
      return { id: m.id, left: round2(Math.max(remain, 0)) };
    });
    const freshMax = round2(left.reduce((s, m) => s + m.left, 0));
    if (amount > freshMax + 0.009) {
      errEl.textContent = `That is more than the remaining ${money(freshMax)}.`;
      errEl.hidden = false;
      return;
    }

    // Fill each member in turn; whatever is still left moves to the next.
    let rest = amount;
    const rows = [];
    const fullyPaid = [];   /* loan ids whose last rupee just came back */
    for (const m of left) {
      if (rest <= 0.009) break;
      const take = round2(Math.min(m.left, rest));
      if (take <= 0) continue;
      rows.push({
        paid_at: $("#pay-date").value || todayISO(),
        amount: take,
        method: $("#pay-method").value,
        payer: $("#pay-payer").value.trim() || null,
        notes: $("#pay-notes").value.trim() || null,
        sale_id: !isPurchase && !isLoan ? m.id : null,
        purchase_id: isPurchase ? m.id : null,
        payable_id: null,
        loan_id: isLoan ? m.id : null,
      });
      if (isLoan && m.left - take <= 0.009) fullyPaid.push(m.id);
      rest = round2(rest - take);
    }
    if (!rows.length) return;
    const { error } = await sb.from("payments").insert(rows);
    if (error) throw error;

    /* loans that just got their last rupee are marked Returned automatically */
    if (isLoan && fullyPaid.length) {
      const { error: rErr } = await sb
        .from("personal_loans")
        .update({ returned_at: new Date().toISOString() })
        .in("id", fullyPaid)
        .is("returned_at", null);
      if (rErr) toast(rErr.message, true);
    }

    closeModals();
    const after = round2(freshMax - amount);
    if (after > 0.009) toast("Payment added");
    else if (isLoan) toast("Fully received ✓ — nothing left to get back");
    else if (isPurchase) toast("Fully paid ✓ — nothing left to pay");
    else toast("Fully paid ✓ — nothing left to receive");

    // Refresh the screen the block lives on.
    if (isLoan) {
      if (state.view === "loans") loadLoans();
      else if (state.view === "receivables") loadReceivables();
      else if (state.view === "dashboard") loadDashboard();
    } else if (isPurchase) {
      if (state.view === "payables") loadPayables();
      loadPurchases();
    } else {
      if (state.view === "sales") loadSales();
      else if (state.view === "receivables") loadReceivables();
      else if (state.view === "dashboard") loadDashboard();
    }
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally {
    busy(false);
  }
}

/* ============ Payments tab (every payment, one list) ============ */

/* Loads all payments plus the name behind each target, then draws the tab.
   Rows for a flow this user may not read are dropped, so a payables-only
   account never sees sale or loan payments here. */
async function loadPayments() {
  busy(true);
  try {
    const [pR, sR, lR, bR, puR] = await Promise.all([
      sb.from("payments").select("*")
        .order("paid_at", { ascending: false })
        .order("created_at", { ascending: false }),
      sb.from("sales").select("id,customer_name,source"),
      sb.from("personal_loans").select("id,person"),
      sb.from("payables").select("id,party"),
      sb.from("purchases").select("id,supplier,title"),
    ]);
    const bad = [pR, sR, lR, bR, puR].find((r) => r.error);
    if (bad) throw bad.error;

    const saleMap = {}, loanMap = {}, oweMap = {}, buyMap = {};
    for (const r of sR.data || []) saleMap[r.id] = r;
    for (const r of lR.data || []) loanMap[r.id] = r;
    for (const r of bR.data || []) oweMap[r.id] = r;
    for (const r of puR.data || []) buyMap[r.id] = r;

    /* read access mirrors the payments rows this user is allowed to see */
    const canSale = canAny(["sales", "receivables"], "read");
    const canLoan = can("loans", "read");
    const canOwe = can("payables", "read");
    const canBuy = canAny(["purchases", "payables"], "read");

    state.paymentRows = (pR.data || [])
      .map((p) => {
        if (p.sale_id) {
          if (!canSale) return null;
          const s = saleMap[p.sale_id];
          return { ...p, kind: "sale", kindLabel: "Sale", party: s?.customer_name || "Sale", source: s?.source || "" };
        }
        if (p.loan_id) {
          if (!canLoan) return null;
          const l = loanMap[p.loan_id];
          return { ...p, kind: "loan", kindLabel: "Loan", party: l?.person || "Loan" };
        }
        if (p.payable_id) {
          if (!canOwe) return null;
          const b = oweMap[p.payable_id];
          return { ...p, kind: "payable", kindLabel: "Owe", party: b?.party || "Owe entry" };
        }
        if (p.purchase_id) {
          if (!canBuy) return null;
          const b = buyMap[p.purchase_id];
          return { ...p, kind: "purchase", kindLabel: "Purchase", party: b?.supplier || oneLine(b?.title) || "Purchase" };
        }
        return null;
      })
      .filter(Boolean);

    renderPayments();
  } finally {
    busy(false);
  }
}

/* Draws the Payments tab: summary cards, search + ⚙ filters, and the rows. */
function renderPayments() {
  const all = state.paymentRows || [];

  /* in = money received (sale / loan), out = money paid (owe / purchase) */
  const inRows = all.filter((r) => r.kind === "sale" || r.kind === "loan");
  const outRows = all.filter((r) => r.kind === "payable" || r.kind === "purchase");
  const cash = all.filter((r) => r.method === "cash").reduce((s, r) => s + num(r.amount), 0);
  const bank = all.filter((r) => r.method === "bank").reduce((s, r) => s + num(r.amount), 0);

  $("#payment-summary").innerHTML = `
      <div class="stat tone-green"><div class="stat-label">Received</div><div class="stat-value">${money(inRows.reduce((s, r) => s + num(r.amount), 0))}</div><div class="stat-sub">${inRows.length} payment${inRows.length === 1 ? "" : "s"} · sales &amp; loans</div></div>
      <div class="stat tone-red"><div class="stat-label">Paid out</div><div class="stat-value">${money(outRows.reduce((s, r) => s + num(r.amount), 0))}</div><div class="stat-sub">${outRows.length} payment${outRows.length === 1 ? "" : "s"} · owes &amp; purchases</div></div>
      <div class="stat tone-brand"><div class="stat-label">All payments</div><div class="stat-value">${all.length}</div><div class="stat-sub">${money(cash)} cash · ${money(bank)} bank</div></div>`;

  /* search matches the person, who handed it over, or the note */
  const q = state.paymentSearch.toLowerCase();
  const searched = all.filter(
    (r) =>
      !q ||
      (r.party || "").toLowerCase().includes(q) ||
      (r.payer || "").toLowerCase().includes(q) ||
      (r.notes || "").toLowerCase().includes(q)
  );
  const rows = applyListFilters("payments", searched, all);

  $("#payment-list").innerHTML = rows.length
    ? rows
        .map((r) => {
          const isIn = r.kind === "sale" || r.kind === "loan";
          return `<div class="row" data-id="${r.id}">
            <div class="row-main">
              <div class="row-title">${esc(r.party)}
                <span class="badge badge-${r.kind}">${esc(r.kindLabel)}</span>
                <span class="badge badge-${r.method}">${esc(r.method)}</span>
              </div>
              <div class="row-sub">${fmtDate(r.paid_at)}${r.payer ? " · given by " + esc(r.payer) : ""}${r.notes ? " · " + esc(r.notes) : ""}</div>
            </div>
            <div class="row-right">
              <div class="row-amount ${isIn ? "bal-ok" : "bal-due"}">${isIn ? "+" : "−"}${money(r.amount)}</div>
              <div class="row-bal" style="color:var(--muted)">${isIn ? "received" : "paid"}</div>
            </div>
          </div>`;
        })
        .join("")
    : `<div class="empty">${
        all.length === 0 || !listFiltersActive("payments")
          ? "No payments recorded yet."
          : "Nothing matches these filters."
      }</div>`;

  /* clicking a row shows that target's payment history (read-only sheet) */
  $$("#payment-list .row").forEach((el) => {
    const r = all.find((x) => x.id === el.dataset.id);
    el.addEventListener("click", () => {
      const targetId = r.sale_id || r.loan_id || r.payable_id || r.purchase_id;
      openPaymentModal(r.kind, targetId, `${r.party} — payment history`, 0);
    });
  });
}
