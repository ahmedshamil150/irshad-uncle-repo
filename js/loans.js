/* ============================================================
   loans.js - money we gave out (personal loans)
   -----------------------------------------------------------
   List with returned/late state, optional installment schedule of returns,
   and the loan detail sheet (schedule + recorded returns).
   PROVIDES: loadLoans, renderLoans, setLoanReturned, openLoanForm, saveLoan,
     openLoanDetail
   ============================================================ */

/* ============ personal loans (money we gave out) ============ */

/* Pull every loan plus its schedule and returns from the DB, then rebuild the list. */
async function loadLoans() {
  busy(true);
  try {
    /* fetch loans, their given-in-parts rows, installment schedules and returns */
    const [lR, iR, pR, ptR] = await Promise.all([
      sb.from("personal_loans").select("*")
        .order("loan_date", { ascending: false })
        .order("created_at", { ascending: false }),
      sb.from("loan_installments").select("loan_id,installment_no,due_date,amount"),
      sb.from("payments").select("loan_id,amount"),
      sb.from("loan_parts").select("loan_id"),
    ]);
    if (lR.error) throw lR.error;
    if (iR.error) throw iR.error;
    if (pR.error) throw pR.error;
    /* before the schema update is run, loan_parts may not exist yet — the
       list must still load his loans (just without the "N parts" note) */
    if (ptR.error && !isMissingTable(ptR.error, "loan_parts")) throw ptR.error;

    /* index returns by loan, schedule rows by loan (sorted by installment no),
       and count how many parts each loan was handed over in */
    const pay = {};
    for (const p of pR.data || []) if (p.loan_id) pay[p.loan_id] = (pay[p.loan_id] || 0) + num(p.amount);
    const instMap = {};
    for (const s of iR.data || []) (instMap[s.loan_id] ||= []).push(s);
    for (const k of Object.keys(instMap)) instMap[k].sort((a, b) => a.installment_no - b.installment_no);
    const partCount = {};
    for (const p of ptR.data || []) partCount[p.loan_id] = (partCount[p.loan_id] || 0) + 1;

    /* per loan: what came back, what's left, installments settled, and if any is overdue */
    const today = todayISO();
    state.loanRows = (lR.data || []).map((r) => {
      const received = round2(pay[r.id] || 0);
      const sched = instMap[r.id] || [];
      /* payments allocate FIFO over the schedule — same rule as sales */
      let unpaidBefore = 0, instPaid = 0, overdueInst = false;
      for (const s of sched) {
        const a = num(s.amount);
        const allocated = Math.min(Math.max(received - unpaidBefore, 0), a);
        unpaidBefore += a;
        if (a - allocated <= 0.009) instPaid++;
        else if (s.due_date < today) overdueInst = true;
      }
      return {
        ...r,
        received,
        left: round2(num(r.amount) - received),
        instCount: sched.length,
        instPaid,
        overdueInst,
        partCount: partCount[r.id] || 0,
      };
    });
    renderLoans();
  } finally {
    busy(false);
  }
}

/* People are grouped by name, ignoring case and extra spaces, so "Akmal"
   and " akmal " land under the same heading in the Loans list. */
const loanPersonKey = (name) =>
  String(name || "").trim().replace(/\s+/g, " ").toLowerCase();

/* Redraw the loans screen: person suggestions, summary cards and the row list. */
function syncLoanVisibilityBtn() {
  const btn = $("#loan-visibility-btn");
  if (!btn) return;
  const on = !!state.showLoanAmounts;
  btn.textContent = on ? "🙈 Hide amounts" : "👁 Show amounts";
  btn.classList.toggle("is-on", on);
}

function renderLoans() {
    const rows = state.loanRows;
    const today = todayISO();
    syncLoanVisibilityBtn();

    /* unique people already lent to — powers the search box suggestions
       (case/space variants of the same name appear only once) */
    const seenPeople = new Set();
    $("#loan-names").innerHTML = rows
      .filter((r) => {
        const k = loanPersonKey(r.person);
        if (!k || seenPeople.has(k)) return false;
        seenPeople.add(k);
        return true;
      })
      .map((r) => `<option value="${esc(String(r.person || "").trim())}"></option>`)
      .join("");

    /* split into still-out vs returned, and flag anything past due (or with an overdue installment) */
    const open = rows.filter((r) => !r.returned_at);
    const back = rows.filter((r) => r.returned_at);
    const late = open.filter((r) => (r.due_date && r.due_date < today) || r.overdueInst);
    /* "still to get back" = what is actually left of each loan, part by part included */
    const outTotal = open.reduce((s, r) => s + Math.max(r.left, 0), 0);
    const allTotal = rows.reduce((s, r) => s + num(r.amount), 0);
    const lateTotal = late.reduce((s, r) => s + Math.max(r.left, 0), 0);

    const showAmt = !!state.showLoanAmounts;
    const mask = (val) =>
      showAmt
        ? money(val)
        : `<span class="loan-masked" data-real="${esc(money(val))}" title="Tap to reveal">••••••</span>`;

    /* three summary cards: still to get back, past the due date, total given */
    $("#loan-summary").innerHTML = `
      <div class="stat tone-red"><div class="stat-label">Still to get back</div><div class="stat-value">${mask(outTotal)}</div><div class="stat-sub">${open.length} loan${open.length === 1 ? "" : "s"} out</div></div>
      <div class="stat tone-amber"><div class="stat-label">Past the due date</div><div class="stat-value">${late.length}</div><div class="stat-sub">${mask(lateTotal)} late</div></div>
      <div class="stat tone-brand"><div class="stat-label">Given out (all)</div><div class="stat-value">${mask(allTotal)}</div><div class="stat-sub">${back.length} returned</div></div>`;

    /* search box + ⚙ filters decide which rows are actually shown */
    const q = state.loanSearch.toLowerCase();
    const searched = rows.filter((r) => !q || (r.person || "").toLowerCase().includes(q));
    const shown = applyListFilters("loans", searched, rows);

    /* what may THIS user do here (see core.js): Returned/Edit need write
       access, ✕ needs the flow's delete tick; the detail sheet stays
       viewable by readers, only its action buttons disappear */
    const canWrite = can("loans", "write");
    const canDel = canDelete("loans");

    /* ---- one heading per person: all of his loans live under that name ---- */
    if (!state.loanOpenGroups) state.loanOpenGroups = new Set();   /* which headings are expanded */
    const groupMap = new Map();
    for (const r of shown) {
      const k = loanPersonKey(r.person) || "(no name)";
      if (!groupMap.has(k)) {
        groupMap.set(k, { key: k, name: String(r.person || "").trim() || "(no name)", rows: [] });
      }
      groupMap.get(k).rows.push(r);
    }
    const groups = [...groupMap.values()];

    /* one nested row for a single loan: its own date, details, balance and buttons */
    const memberRow = (r) => {
      const isBack = !!r.returned_at;
      const isLate = !isBack && ((r.due_date && r.due_date < today) || r.overdueInst);
      const hasInst = r.instCount > 0;
      const paidSome = r.received > 0.009;
      const fullyBack = !isBack && r.left <= 0.009;
      const amtShown = !isBack && paidSome ? Math.max(r.left, 0) : r.amount;
      const amtLabel = isBack
        ? "returned"
        : fullyBack
          ? "fully paid"
          : hasInst
            ? `left · ${r.instPaid}/${r.instCount} back`
            : paidSome ? "left" : "to get back";

      const bits = [];
      if (paidSome) bits.push(`Paid ${mask(r.received)}`);
      if (r.partCount > 1) bits.push(`${r.partCount} parts`);
      if (r.due_date) bits.push("Back by " + fmtDate(r.due_date));
      if (hasInst) bits.push(`${r.instCount} installment${r.instCount === 1 ? "" : "s"}`);
      if (isBack && r.returned_at) bits.push("Back on " + fmtDate(String(r.returned_at).slice(0, 10)));
      if (r.notes) bits.push(esc(r.notes));

      return `<div class="row" data-id="${r.id}">
        <div class="row-main">
          <div class="row-title">Given ${fmtDate(r.loan_date)}
            ${isBack ? '<span class="badge badge-paid">Returned</span>' : isLate ? '<span class="badge badge-overdue">Late</span>' : ""}
            ${hasInst && !isBack ? '<span class="badge badge-pending">Installments</span>' : ""}
          </div>
          <div class="row-sub">${bits.join(" · ") || "Tap for full details"}</div>
        </div>
        <div class="row-right">
          <div class="row-amount ${isBack || fullyBack ? "" : "bal-due"}">${mask(amtShown)}</div>
          <div class="row-bal" style="color:var(--muted)">${amtLabel}</div>
        </div>
        ${canWrite || canDel ? `<div class="row-actions">
          ${canWrite && !isBack && r.left > 0.009 ? `<button type="button" class="btn btn-sm btn-primary" data-act="pay">+ Return</button>` : ""}
          ${canWrite ? (isBack
            ? `<button type="button" class="btn btn-sm btn-ghost" data-act="undo">↩ Not back yet</button>`
            : `<button type="button" class="btn btn-sm btn-ghost" data-act="back">✓ Returned</button>`) : ""}
          ${canWrite ? `<button type="button" class="btn btn-sm btn-ghost" data-act="edit">Edit</button>` : ""}
          ${canDel ? `<button type="button" class="btn btn-sm btn-ghost" data-act="del">✕</button>` : ""}
        </div>` : ""}
      </div>`;
    };

    /* a collapsible heading for a person: totals (loan / paid / left) + actions.
       Collapsed by default; clicking it opens every loan record underneath. */
    const groupHTML = (g) => {
      const isOpen = state.loanOpenGroups.has(g.key);
      const given = round2(g.rows.reduce((s, r) => s + num(r.amount), 0));
      const paid = round2(g.rows.reduce((s, r) => s + num(r.received), 0));
      const openRows = g.rows.filter((r) => !r.returned_at);
      const left = round2(openRows.reduce((s, r) => s + Math.max(num(r.left), 0), 0));
      const allBack = openRows.length === 0;
      const anyLate = openRows.some((r) => (r.due_date && r.due_date < today) || r.overdueInst);
      const latest = g.rows.reduce((d, r) => (!d || r.loan_date > d ? r.loan_date : d), "");
      return `<div class="row-group loan-group ${isOpen ? "is-open" : ""}" data-key="${esc(g.key)}">
        <div class="grp-head loan-grp-head" aria-expanded="${isOpen ? "true" : "false"}">
          <div class="row-main">
            <div class="row-title"><span class="loan-grp-caret">▸</span>${esc(g.name)}
              <span class="badge badge-loan">${g.rows.length} ${g.rows.length === 1 ? "loan" : "loans"}</span>
              ${allBack ? '<span class="badge badge-paid">All returned</span>' : anyLate ? '<span class="badge badge-overdue">Late</span>' : ""}
            </div>
            <div class="grp-totals">
              <span>Total loan <b>${mask(given)}</b></span>
              <span>Total paid <b>${mask(paid)}</b></span>
              ${latest ? `<span>Latest ${fmtDate(latest)}</span>` : ""}
            </div>
          </div>
          <div class="row-right">
            <div class="row-amount ${left > 0.009 ? "bal-due" : ""}">${mask(left)}</div>
            <div class="row-bal" style="color:var(--muted)">${left > 0.009 ? "left to get back" : "all back"}</div>
          </div>
          ${canWrite ? `<div class="row-actions">
            ${left > 0.009 ? `<button type="button" class="btn btn-sm btn-primary" data-grpact="pay">+ Record payment</button>` : ""}
            <button type="button" class="btn btn-sm btn-ghost" data-grpact="give">+ Give again</button>
          </div>` : ""}
        </div>
        <div class="grp-members" ${isOpen ? "" : "hidden"}>${g.rows.map(memberRow).join("")}</div>
      </div>`;
    };

    $("#loan-list").innerHTML = shown.length
      ? groups.map(groupHTML).join("")
      : `<div class="empty">${listFiltersActive("loans") ? "No loans match these filters." : "No loans yet."}</div>`;

    /* wire each person's heading: expand/collapse + record payment + give again */
    const groupByKey = new Map(groups.map((g) => [g.key, g]));
    $$("#loan-list .loan-group").forEach((el) => {
      const g = groupByKey.get(el.dataset.key);
      if (!g) return;
      const head = el.querySelector(".loan-grp-head");
      const members = el.querySelector(".grp-members");
      const setOpen = (open) => {
        el.classList.toggle("is-open", open);
        head.setAttribute("aria-expanded", open ? "true" : "false");
        members.hidden = !open;
        if (open) state.loanOpenGroups.add(g.key);
        else state.loanOpenGroups.delete(g.key);
      };
      head.addEventListener("click", (e) => {
        const masked = e.target.closest(".loan-masked");
        if (masked) {
          e.stopPropagation();
          masked.textContent = masked.dataset.real;
          masked.classList.remove("loan-masked");
          return;
        }
        const act = e.target.closest("[data-grpact]")?.dataset.grpact;
        if (act === "give") {
          openLoanForm(null, g.name);
          return;
        }
        if (act === "pay") {
          const openRows = g.rows
            .filter((r) => !r.returned_at && r.left > 0.009)
            .sort((a, b) =>
              String(a.loan_date).localeCompare(String(b.loan_date)) ||
              String(a.created_at || "").localeCompare(String(b.created_at || ""))
            );
          if (!openRows.length) return;
          const totalLeft = round2(openRows.reduce((s, r) => s + num(r.left), 0));
          openPaymentModal(
            "loan-group",
            openRows[0].id,
            `${g.name} — still to get back ${money(totalLeft)}`,
            totalLeft,
            openRows.map((r) => r.id)
          );
          return;
        }
        setOpen(!state.loanOpenGroups.has(g.key));
      });
    });

    /* wire each loan row inside a heading: return / payment / edit / delete / details */
    $$("#loan-list .grp-members .row").forEach((el) => {
      const r = rows.find((x) => x.id === el.dataset.id);
      if (!r) return;
      el.addEventListener("click", (e) => {
        const masked = e.target.closest(".loan-masked");
        if (masked) {
          e.stopPropagation();
          masked.textContent = masked.dataset.real;
          masked.classList.remove("loan-masked");
          return;
        }
        const act = e.target.closest("[data-act]")?.dataset.act;
        if (act === "pay") {
          if (r.left <= 0.009) return toast("The full amount is already back.", true);
          openPaymentModal("loan", r.id, `${r.person} — still to get back ${money(r.left)}`, r.left);
        } else if (act === "back") setLoanReturned(r, true);
        else if (act === "undo") setLoanReturned(r, false);
        else if (act === "edit") openLoanForm(r);
        else if (act === "del")
          askConfirm("Delete this loan?", `Delete the ${money(r.amount)} loan to ${r.person} (given ${fmtDate(r.loan_date)})?${r.instCount || r.partCount ? " Its schedule, parts and returns will also be removed." : ""}`, async () => {
            busy(true);
            const { error } = await sb.from("personal_loans").delete().eq("id", r.id);
            busy(false);
            if (error) return toast(error.message, true);
            toast("Loan deleted");
            loadLoans();
          });
        else openLoanDetail(r.id);   /* readers may look too */
      });
    });

    /* tapping any masked amount in summary cards reveals it */
    $$("#loan-summary .loan-masked").forEach((m) =>
      m.addEventListener("click", (e) => {
        e.stopPropagation();
        m.textContent = m.dataset.real;
        m.classList.remove("loan-masked");
      })
    );
}

/* Flip a loan between "returned" and "still to get back" (sets/clears returned_at). */
async function setLoanReturned(r, returned) {
  busy(true);
  const { error } = await sb
    .from("personal_loans")
    .update({ returned_at: returned ? new Date().toISOString() : null })
    .eq("id", r.id);
  busy(false);
  if (error) return toast(error.message, true);
  toast(returned ? "Marked as returned" : "Back on the list to get back");
  loadLoans();
}

/* Open the loan form: blank for a new loan (optionally pre-filled with the
   person from a group heading), or filled in to edit an existing one. */
async function openLoanForm(r = null, prefillPerson = "") {
  try {
    /* start clean, then fill in the loan's values (defaults when adding new) */
    $("#loan-form").reset();
    $("#loan-form-error").hidden = true;
    $("#loan-id").value = r?.id || "";
    $("#loan-modal-title").textContent = r ? "Edit loan" : "New loan";
    $("#loan-date").value = r?.loan_date || todayISO();
    $("#loan-person").value = r?.person || prefillPerson || "";
    $("#loan-amount").value = r ? num(r.amount) : "";
    $("#loan-due").value = r?.due_date || "";
    $("#loan-notes").value = r?.notes || "";
    $("#loan-installment").checked = false;
    $("#loan-inst-count").value = "12";
    $("#loan-inst-first").value = "";
    /* parts start empty; the checkbox is ticked only when the saved loan has them */
    $("#loan-parts").checked = false;
    $("#loan-parts-disclose").open = false;
    $("#loan-parts-list").innerHTML = "";
    $("#loan-parts-total").innerHTML = "";
    if (r) {
      /* restore the saved return schedule and the money-given parts */
      const [schedR, partsR] = await Promise.all([
        sb.from("loan_installments").select("*").eq("loan_id", r.id).order("installment_no"),
        sb.from("loan_parts").select("*").eq("loan_id", r.id).order("part_no"),
      ]);
      if (schedR.error) throw schedR.error;
      if (partsR.error && !isMissingTable(partsR.error, "loan_parts")) throw partsR.error;
      const sched = schedR.data || [];
      if (sched.length) {
        $("#loan-installment").checked = true;
        $("#loan-inst-count").value = String(sched.length);
        $("#loan-inst-first").value = sched[0].due_date;
      }
      if (partsR.data?.length) {
        $("#loan-parts").checked = true;
        $("#loan-parts-disclose").open = true;
        for (const p of partsR.data) addLoanPartRow(p);
      }
    }
    syncLoanForm();
    syncLoanParts();
    openModal("modal-loan");
  } catch (err) {
    toast(err.message, true);
  }
}

/* ---- money given in parts (5 lac on one date, 5 lac on another, …) ---- */

/* Append one editable part row. `part` is a saved DB row (or {}) for a new row. */
function addLoanPartRow(part = {}) {
  const row = document.createElement("div");
  row.className = "part-row";
  row.innerHTML = `
    <div class="part-head">
      <span class="part-no">Part</span>
      <button type="button" class="icon-del part-del" title="Remove part">✕</button>
    </div>
    <div class="grid-2">
      <label class="field"><span>Given on</span>
        <input type="date" class="part-date" />
      </label>
      <label class="field"><span>Amount (Rs)</span>
        <input type="text" class="part-amount amt" inputmode="decimal" autocomplete="off" placeholder="e.g. 5l" />
      </label>
    </div>
    <div class="grid-2">
      <label class="field"><span>Mean</span>
        <select class="part-method">
          <option value="cash">Cash</option>
          <option value="bank">Bank</option>
          <option value="other">Other</option>
        </select>
      </label>
      <label class="field"><span>Notes</span>
        <input type="text" class="part-notes" placeholder="e.g. transfer ref (optional)" />
      </label>
    </div>`;
  row.querySelector(".part-date").value = part.given_on || $("#loan-date").value || todayISO();
  row.querySelector(".part-amount").value = part.amount ? num(part.amount) : "";
  row.querySelector(".part-method").value = part.method || "cash";
  row.querySelector(".part-notes").value = part.notes || "";
  $("#loan-parts-list").appendChild(row);
  renumberLoanParts();
  syncLoanParts();
  return row;
}

/* Keep the part numbers (Part 1, Part 2…) in step after adding/removing rows. */
function renumberLoanParts() {
  $$("#loan-parts-list .part-row").forEach((row, i) => {
    row.querySelector(".part-no").textContent = `Part ${i + 1}`;
  });
}

/* Read every part row into plain objects; invalid amounts stay NaN for validation. */
function readLoanParts() {
  return [...$$("#loan-parts-list .part-row")].map((row) => ({
    given_on: row.querySelector(".part-date").value,
    amount: parseAmount(row.querySelector(".part-amount").value),
    method: row.querySelector(".part-method").value,
    notes: row.querySelector(".part-notes").value.trim() || null,
  }));
}

/* Show/hide the parts editor and keep the single date + amount fields in step:
   in parts mode they become the FIRST date and the SUM of all parts. */
function syncLoanParts() {
  const useParts = $("#loan-parts").checked;
  $("#loan-parts-fields").hidden = !useParts;
  $("#loan-date").disabled = useParts;
  $("#loan-amount").disabled = useParts;
  $("#loan-date-label").textContent = useParts ? "First given (auto)" : "Given on *";
  $("#loan-amount-label").textContent = useParts ? "Total amount (auto)" : "Amount (Rs) *";

  if (!useParts) {
    $("#loan-parts-total").innerHTML = "";
    return;
  }
  const parts = readLoanParts();
  const total = round2(parts.reduce((s, p) => s + (Number.isNaN(p.amount) ? 0 : p.amount), 0));
  const dates = parts.map((p) => p.given_on).filter(Boolean).sort();
  if (dates.length) $("#loan-date").value = dates[0];
  $("#loan-amount").value = total > 0 ? String(total) : "";

  $("#loan-parts-total").innerHTML = parts.length
    ? `<div class="inst-line"><span>${parts.length} part${parts.length === 1 ? "" : "s"}</span><span>${money(total)} given in total</span></div>
       ${dates.length ? `<div class="inst-line"><span>First ${fmtDate(dates[0])}</span><span>Last ${fmtDate(dates[dates.length - 1])}</span></div>` : ""}`
    : "Add each part with its own date, amount, mean and note.";
  /* the return schedule is built from the total, so keep its preview in step */
  if ($("#loan-installment").checked) renderLoanInstPreview();
}

/* Show/hide the installment fields based on the checkbox, and refresh the preview. */
function syncLoanForm() {
  const inst = $("#loan-installment").checked;
  $("#loan-inst-fields").hidden = !inst;
  if (inst) renderLoanInstPreview();
}

/* Preview the return schedule: how much × how many, plus first/last due date. */
function renderLoanInstPreview() {
  const total = amt($("#loan-amount").value);
  const count = Math.max(1, Math.min(120, parseInt($("#loan-inst-count").value, 10) || 0));   /* clamp to 1..120; blank/junk becomes 1 */
  const first = $("#loan-inst-first").value;
  const el = $("#loan-inst-preview");

  /* nothing to show until there's an amount and a first due date */
  if (total <= 0) { el.innerHTML = "Enter the amount above to see the schedule."; return; }
  if (!first) { el.innerHTML = "Pick a first due date to see the schedule."; return; }

  /* the whole loan comes back — nothing is paid up front */
  const rows = buildSchedule(total, count, first);
  const per = rows[0]?.amount || 0;
  el.innerHTML = `
    <div class="inst-line"><span>${count} × ${money(per)}</span><span>${money(total)} to get back</span></div>
    <div class="inst-line"><span>First due ${fmtDate(rows[0].due)}</span><span>Last due ${fmtDate(rows[rows.length - 1].due)}</span></div>`;
}

/* Validate the form, then save the loan (insert or update) and rebuild its schedule. */
async function saveLoan(e) {
  e.preventDefault();
  const errEl = $("#loan-form-error");
  errEl.hidden = true;
  const id = $("#loan-id").value;
  const person = $("#loan-person").value.trim();
  const isInst = $("#loan-installment").checked;
  const count = parseInt($("#loan-inst-count").value, 10) || 0;
  const first = $("#loan-inst-first").value;
  const useParts = $("#loan-parts").checked;
  const parts = useParts ? readLoanParts() : [];
  const fail = (m) => { errEl.textContent = m; errEl.hidden = false; };

  /* validate before touching the database: who, how much, and a sane schedule */
  if (!person) return fail("Please enter who you gave the money to.");

  /* in parts mode the total and first date come from the parts themselves */
  let amountN, loanDate;
  if (useParts) {
    if (!parts.length) return fail("Add at least one part — or untick “given in parts”.");
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (!p.given_on) return fail(`Pick the date for part ${i + 1}.`);
      if (Number.isNaN(p.amount)) return fail(`Part ${i + 1}: ${AMOUNT_HINT}`);
      if (p.amount <= 0) return fail(`Enter the amount for part ${i + 1}.`);
    }
    amountN = round2(parts.reduce((s, p) => s + p.amount, 0));
    loanDate = parts.map((p) => p.given_on).sort()[0];
  } else {
    amountN = parseAmount($("#loan-amount").value);
    loanDate = $("#loan-date").value || todayISO();
    if (Number.isNaN(amountN)) return fail(AMOUNT_HINT);
    if (amountN <= 0) return fail("Enter how much you gave.");
  }

  /* the row we'll write to personal_loans (the id only decides update vs insert) */
  const payload = {
    loan_date: loanDate,
    person,
    amount: round2(amountN),
    due_date: $("#loan-due").value || null,
    notes: $("#loan-notes").value.trim() || null,
  };
  if (isInst) {
    if (count < 1 || count > 120) return fail("Enter between 1 and 120 installments.");
    if (!first) return fail("Pick the first due date.");
  }

  /* schedule of returns; when "Back by" is empty it becomes the last due date */
  let schedule = [];
  if (isInst) {
    schedule = buildSchedule(payload.amount, count, first);
    if (!payload.due_date) payload.due_date = schedule[schedule.length - 1].due;
  }
  if (payload.due_date && payload.due_date < payload.loan_date) return fail("“Back by” is before the day the money was given.");

  /* save: insert a new loan or update the existing row, then rebuild schedule + parts */
  busy(true);
  try {
    let loanId = id;
    if (id) {
      const { error } = await sb.from("personal_loans").update(payload).eq("id", id);
      if (error) throw error;
    } else {
      const { data, error } = await sb.from("personal_loans").insert(payload).select("id").single();
      if (error) throw error;
      loanId = data.id;
    }

    /* the schedule always follows what the form says (same rebuild rule as sales) */
    if (id) {
      const { error: delErr } = await sb.from("loan_installments").delete().eq("loan_id", loanId);
      if (delErr) throw delErr;
    }
    if (schedule.length) {
      const rows = schedule.map((r) => ({
        loan_id: loanId, installment_no: r.no, due_date: r.due, amount: r.amount,
      }));
      const { error } = await sb.from("loan_installments").insert(rows);
      if (error) throw error;
    }

    /* rebuild the "money given" parts (a single-amount loan simply has none) */
    const { error: delParts } = await sb.from("loan_parts").delete().eq("loan_id", loanId);
    const missingParts = isMissingTable(delParts, "loan_parts");
    if (delParts && !missingParts) throw delParts;
    if (useParts) {
      if (missingParts) throw new Error(
        "The database is missing the loan_parts table. Run the updated supabase/schema.sql in Supabase, then save again."
      );
      const rows = parts.map((p, i) => ({
        loan_id: loanId,
        part_no: i + 1,
        given_on: p.given_on,
        amount: round2(p.amount),
        method: p.method || "cash",
        notes: p.notes,
      }));
      const { error } = await sb.from("loan_parts").insert(rows);
      if (error) throw error;
    }

    closeModals();
    toast(id ? "Loan updated" : "Loan added");
    loadLoans();
  } catch (err) {
    fail(err.message);
  } finally {
    busy(false);
  }
}

/* ============ loan detail (installment loans: schedule + returns) ============ */

/* Load one loan with its schedule and returns, fill and open the detail sheet. */
async function openLoanDetail(id) {
  busy(true);
  try {
    /* loan row, its money-given parts, installment schedule and every return */
    const [lR, iR, pR, ptR] = await Promise.all([
      sb.from("personal_loans").select("*").eq("id", id).single(),
      sb.from("loan_installments").select("*").eq("loan_id", id).order("installment_no"),
      sb.from("payments").select("*").eq("loan_id", id).order("paid_at"),
      sb.from("loan_parts").select("*").eq("loan_id", id).order("part_no"),
    ]);
    if (lR.error) throw lR.error;
    if (ptR.error && !isMissingTable(ptR.error, "loan_parts")) throw ptR.error;
    const loan = lR.data;
    const inst = iR.data || [];
    const pays = pR.data || [];
    const parts = ptR.data || [];

    /* money received = sum of all returns; left = amount given minus that */
    const received = pays.reduce((s, p) => s + num(p.amount), 0);
    const left = round2(num(loan.amount) - received);
    const today = todayISO();

    /* installment statuses: returns allocate FIFO over the schedule */
    const showAmt = !!state.showLoanAmounts;
    const mask = (val) =>
      showAmt
        ? money(val)
        : `<span class="loan-masked" data-real="${esc(money(val))}" title="Tap to reveal">••••••</span>`;

    let unpaidBefore = 0, nextDue = null, overdueInst = false;   /* unpaidBefore walks the schedule; nextDue = first unpaid due date */
    const instHtml = inst
      .map((row) => {
        const amount = num(row.amount);
        const allocated = Math.min(Math.max(received - unpaidBefore, 0), amount);
        unpaidBefore += amount;
        const short = round2(amount - allocated);
        let status = "paid";
        if (short > 0.009) {
          if (nextDue === null) nextDue = row.due_date;
          if (row.due_date < today) { status = "overdue"; overdueInst = true; }
          else status = allocated > 0 ? "partial" : "pending";
        }
        return `<div class="inst-row ${status === "overdue" ? "is-overdue" : status === "paid" ? "is-paid" : ""}">
          <span class="inst-no">#${row.installment_no}</span>
          <span class="inst-due">${fmtDate(row.due_date)}</span>
          <span class="inst-amt">${mask(amount)}</span>
          <span class="badge badge-${status}">${status}</span>
        </div>`;
      })
      .join("");

    /* late = past its "Back by" date or holding an overdue installment, and not yet returned */
    const isLate = !loan.returned_at && ((loan.due_date && loan.due_date < today) || overdueInst);

    /* what may THIS user do with this loan (see core.js): + Record return,
       the Returned toggle and Edit need write access, Delete and the ✕ on
       each return need the flow's delete tick */
    const canWrite = can("loans", "write");
    const canDel = canDelete("loans");

    /* one line per recorded return with a delete button (or a "none yet" note) */
    const paysHtml = pays.length
      ? pays
          .map(
            (p) => `<div class="pay-item">
            <div class="pi-main"><b>${mask(p.amount)}</b> <span class="badge badge-${p.method}">${p.method}</span>
              <div class="pi-sub">${fmtDate(p.paid_at)}${p.notes ? " · " + esc(p.notes) : ""}</div>
            </div>
            ${canDel ? `<button type="button" class="icon-del" data-delpay="${p.id}" title="Delete return">✕</button>` : ""}
          </div>`
          )
          .join("")
      : `<div class="empty" style="padding:16px">No returns recorded yet.</div>`;

    /* when the loan was handed over in parts, list each part and its own note */
    const partsHtml = parts
      .map(
        (p) => `<div class="pay-item">
          <div class="pi-main"><b>${mask(p.amount)}</b> <span class="badge badge-${p.method}">${esc(p.method)}</span>
            <div class="pi-sub">${fmtDate(p.given_on)}${p.notes ? " · " + esc(p.notes) : ""}</div>
          </div>
        </div>`
      )
      .join("");

    /* build the sheet: title + badges, dates, totals, action buttons, parts, schedule, returns */
    $("#loan-detail-body").innerHTML = `
      <div class="row-title" style="font-size:18px">${esc(loan.person)}
        ${loan.returned_at ? '<span class="badge badge-paid">Returned</span>' : isLate ? '<span class="badge badge-overdue">Late</span>' : inst.length ? '<span class="badge badge-pending">Installments</span>' : ""}
      </div>
      <div class="row-sub" style="margin-bottom:12px">Given ${fmtDate(loan.loan_date)}${parts.length > 1 ? ` · ${parts.length} parts` : ""}${loan.due_date ? " · Back by " + fmtDate(loan.due_date) : ""}${loan.notes ? " · " + esc(loan.notes) : ""}</div>

      <div class="detail-grid">
        <div class="stat tone-brand"><div class="stat-label">Given</div><div class="stat-value">${mask(loan.amount)}</div>
          ${parts.length > 1 ? `<div class="stat-sub">${parts.length} parts</div>` : ""}</div>
        <div class="stat tone-violet"><div class="stat-label">Received back</div><div class="stat-value">${mask(received)}</div>
          <div class="stat-sub">${pays.length} return${pays.length === 1 ? "" : "s"}</div></div>
        <div class="stat ${left > 0.009 ? "tone-red" : "tone-green"}"><div class="stat-label">Left to get back</div>
          <div class="stat-value">${mask(Math.max(left, 0))}</div></div>
        <div class="stat ${nextDue && nextDue < today ? "tone-red" : "tone-amber"}"><div class="stat-label">Next due</div>
          <div class="stat-value">${nextDue ? fmtDate(nextDue) : left > 0.009 ? "—" : "All in"}</div>
          ${nextDue || left > 0.009 ? "" : `<div class="stat-sub">every installment received</div>`}</div>
      </div>

      <div class="detail-actions">
        <button type="button" class="btn btn-ghost btn-sm" id="loan-detail-vis-btn">${showAmt ? "🙈 Hide amounts" : "👁 Show amounts"}</button>
        ${canWrite ? `<button type="button" class="btn btn-primary btn-sm" id="loan-detail-return-btn">+ Record return</button>
        ${loan.returned_at
          ? `<button type="button" class="btn btn-ghost btn-sm" id="loan-detail-back-btn">↩ Not back yet</button>`
          : `<button type="button" class="btn btn-ghost btn-sm" id="loan-detail-back-btn">✓ Returned</button>`}
        <button type="button" class="btn btn-ghost btn-sm" id="loan-detail-edit-btn">Edit</button>` : ""}
        ${canDel ? `<button type="button" class="btn btn-danger btn-sm" id="loan-detail-del-btn">Delete</button>` : ""}
      </div>

      ${parts.length ? `<div class="section-label">Money given${parts.length > 1 ? " in parts" : ""}</div>${partsHtml}` : ""}
      ${inst.length ? `<div class="section-label">Installment schedule</div>${instHtml}` : ""}
      <div class="section-label">Returns received</div>
      ${paysHtml}`;

    /* wire the sheet's buttons: record a return, toggle returned, edit, delete */
    const visBtn = $("#loan-detail-vis-btn");
    if (visBtn) {
      visBtn.onclick = () => {
        state.showLoanAmounts = !state.showLoanAmounts;
        syncLoanVisibilityBtn();
        renderLoans();
        openLoanDetail(loan.id);
      };
    }
    $$("#loan-detail-body .loan-masked").forEach((m) =>
      m.addEventListener("click", (e) => {
        e.stopPropagation();
        m.textContent = m.dataset.real;
        m.classList.remove("loan-masked");
      })
    );

    if (canWrite) {
      $("#loan-detail-return-btn").onclick = () => {
        if (left <= 0.009) return toast("The full amount is already back.", true);
        openPaymentModal("loan", loan.id, `${loan.person} — still to get back ${money(left)}`, left);
      };
      $("#loan-detail-back-btn").onclick = async () => {
        await setLoanReturned(loan, !loan.returned_at);
        openLoanDetail(loan.id).catch(() => {});
      };
      $("#loan-detail-edit-btn").onclick = () => openLoanForm(loan);
    }
    if (canDel)
      $("#loan-detail-del-btn").onclick = () =>
        askConfirm("Delete loan?", `Delete the ${money(loan.amount)} loan to ${loan.person}? Its schedule and returns will also be removed.`, async () => {
          busy(true);
          const { error } = await sb.from("personal_loans").delete().eq("id", loan.id);
          busy(false);
          if (error) return toast(error.message, true);
          closeModals();
          toast("Loan deleted");
          loadLoans();
        });
    /* the ✕ on each recorded return deletes just that return (after confirmation) */
    if (canDel)
      $$("#loan-detail-body [data-delpay]").forEach((b) =>
      b.addEventListener("click", () =>
        askConfirm("Delete return?", "This return will be removed and the amounts updated.", async () => {
          busy(true);
          const { error } = await sb.from("payments").delete().eq("id", b.dataset.delpay);
          busy(false);
          if (error) return toast(error.message, true);
          toast("Return deleted");
          openLoanDetail(loan.id);
          loadLoans();
        })
      )
    );

    openModal("modal-loan-detail");
  } finally {
    busy(false);
  }
}
