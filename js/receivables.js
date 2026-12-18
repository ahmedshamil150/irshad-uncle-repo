/* ============================================================
   receivables.js - To receive: money coming back to us
   -----------------------------------------------------------
   Combines two kinds of incoming money in one list:
     · unpaid sale balances (customers still owe us)
     · loans we gave out that are not fully back
   Both rows carry the same normalised fields (name / date / bal /
   overdue) so the shared ⚙ filters and search work across them.
   PROVIDES: loadReceivables, renderReceivables
   ============================================================ */

/* ============ receivables ============ */
// Loads sales, loans, their payments and overdue installments, then works out
// who still owes us what (a sale balance or a loan still to come back).
async function loadReceivables() {
  busy(true);
  try {
    const [sR, pR, iR, lR, liR, ptR] = await Promise.all([
      sb.from("sales").select("*").order("sale_date", { ascending: true }),
      sb.from("payments").select("sale_id,loan_id,amount"),
      sb.from("installments").select("sale_id,due_date").lt("due_date", todayISO()),
      sb.from("personal_loans").select("*").order("loan_date", { ascending: true }),
      sb.from("loan_installments").select("loan_id,installment_no,due_date,amount"),
      sb.from("loan_parts").select("loan_id"),
    ]);
    if (sR.error) throw sR.error;
    if (pR.error) throw pR.error;
    if (lR.error) throw lR.error;
    if (liR.error) throw liR.error;
    /* optional parts table: absent until the schema update is run — keep going */
    if (ptR.error && !isMissingTable(ptR.error, "loan_parts")) throw ptR.error;

    /* money already paid/returned, kept per sale and per loan */
    const paySale = {}, payLoan = {};
    for (const p of pR.data || []) {
      if (p.sale_id) paySale[p.sale_id] = (paySale[p.sale_id] || 0) + num(p.amount);
      if (p.loan_id) payLoan[p.loan_id] = (payLoan[p.loan_id] || 0) + num(p.amount);
    }
    const saleOverdue = new Set((iR.data || []).map((r) => r.sale_id));
    const today = todayISO();

    /* loans' installment schedules, grouped by loan and in order */
    const instMap = {};
    for (const s of liR.data || []) (instMap[s.loan_id] ||= []).push(s);
    for (const k of Object.keys(instMap))
      instMap[k].sort((a, b) => a.installment_no - b.installment_no);

    /* how many parts each loan was handed over in (only shown when > 1) */
    const partCount = {};
    for (const p of ptR.data || []) partCount[p.loan_id] = (partCount[p.loan_id] || 0) + 1;

    /* sale rows: total minus cash / bank / adjustment / old loan, minus payments */
    const sales = (sR.data || [])
      .map((r) => ({
        ...r,
        kind: "sale",
        name: r.customer_name,
        date: r.sale_date,
        bal: round2(
          num(r.total_amount) - num(r.cash_amount) - num(r.bank_amount)
          - num(r.adjustment_amount) - num(r.loan_amount) - (paySale[r.id] || 0)
        ),
        overdue: saleOverdue.has(r.id),
      }))
      .filter((r) => r.bal > 0.009);

    /* loan rows: amount given minus returns, skipping ones already marked
       Returned. Installment statuses follow the same FIFO rule as the Loans tab. */
    const loans = (lR.data || [])
      .map((r) => {
        const received = round2(payLoan[r.id] || 0);
        const sched = instMap[r.id] || [];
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
          kind: "loan",
          name: r.person,
          date: r.loan_date,
          bal: round2(num(r.amount) - received),
          received,
          instCount: sched.length,
          instPaid,
          partCount: partCount[r.id] || 0,
          overdue: (!!r.due_date && r.due_date < today) || overdueInst,
        };
      })
      .filter((r) => !r.returned_at && r.bal > 0.009);

    /* one list, oldest entry first (the order the old To receive list used) */
    state.recOpen = [...sales, ...loans].sort((a, b) =>
      String(a.date || "").localeCompare(String(b.date || ""))
    );
    renderReceivables();
  } finally {
    busy(false);
  }
}

// Draws the summary cards and the combined sale/loan list, then wires each row.
function renderReceivables() {
  const open = state.recOpen || [];

  const total = open.reduce((s, r) => s + r.bal, 0);
  const overdueRows = open.filter((r) => r.overdue);
  const overdue = overdueRows.reduce((s, r) => s + r.bal, 0);
  const loanRows = open.filter((r) => r.kind === "loan");
  const loanTotal = loanRows.reduce((s, r) => s + r.bal, 0);
  const saleCount = open.length - loanRows.length;

  /* loan totals only make sense for someone allowed to read loans */
  const seeLoans = can("loans", "read");
  const thirdCard = seeLoans
    ? `<div class="stat tone-violet"><div class="stat-label">Loans to get back</div><div class="stat-value">${money(loanTotal)}</div><div class="stat-sub">${loanRows.length} loan${loanRows.length === 1 ? "" : "s"} still out</div></div>`
    : `<div class="stat tone-brand"><div class="stat-label">Sales with balance</div><div class="stat-value">${saleCount}</div></div>`;

  $("#receivable-summary").innerHTML = `
      <div class="stat tone-red"><div class="stat-label">Total to receive</div><div class="stat-value">${money(total)}</div><div class="stat-sub">${saleCount} sale${saleCount === 1 ? "" : "s"}${seeLoans ? ` + ${loanRows.length} loan${loanRows.length === 1 ? "" : "s"}` : ""}</div></div>
      <div class="stat tone-amber"><div class="stat-label">Overdue</div><div class="stat-value">${overdueRows.length}</div><div class="stat-sub">${money(overdue)} late</div></div>
      ${thirdCard}`;

  /* search matches the customer / person name on either kind of row */
  const q = state.recSearch.toLowerCase();
  const searched = open.filter((r) => !q || (r.name || "").toLowerCase().includes(q));
  const rows = applyListFilters("receivables", searched, open);

  /* each kind is paid from its own flow's write grant */
  const canSalePay = can("receivables", "write");
  const canLoanPay = can("loans", "write");

  $("#receivable-list").innerHTML = rows.length
    ? rows
        .map((r) => {
          const isSale = r.kind === "sale";
          const canPay = isSale ? canSalePay : canLoanPay;
          const sub = isSale
            ? `Sold ${fmtDate(r.sale_date)} · Total ${money(r.total_amount)}`
            : `Given ${fmtDate(r.loan_date)}${r.partCount > 1 ? ` · ${r.partCount} parts` : ""}${r.due_date ? " · back by " + fmtDate(r.due_date) : ""}${r.instCount ? ` · ${r.instPaid}/${r.instCount} installments back` : ""}`;
          return `<div class="row" data-kind="${r.kind}" data-id="${r.id}">
            <div class="row-main">
              <div class="row-title">${esc(r.name)}
                ${isSale
                  ? `<span class="badge badge-${r.source}">${esc(srcName(r.source))}</span>`
                  : '<span class="badge badge-loan">Loan</span>'}
                ${r.overdue ? '<span class="badge badge-overdue">Overdue</span>' : ""}
              </div>
              <div class="row-sub">${sub}</div>
            </div>
            <div class="row-right">
              <div class="row-amount bal-due">${money(r.bal)}</div>
              <div class="row-bal" style="color:var(--muted)">${isSale ? "left" : "to get back"}</div>
            </div>
            ${canPay ? `<div class="row-actions">
              <button type="button" class="btn btn-sm btn-primary" data-act="pay">${isSale ? "✓ Paid all" : "+ Return"}</button>
            </div>` : ""}
          </div>`;
        })
        .join("")
    : `<div class="empty">${
        open.length === 0
          ? "Nothing to receive — every sale and loan is settled."
          : listFiltersActive("receivables") ? "Nothing matches these filters." : "Nothing to receive."
      }</div>`;

  /* Pay opens the shared payment sheet; otherwise the row opens its own detail
     (sale sheet for a sale, loan sheet for a loan — readers may look too). */
  $$("#receivable-list .row").forEach((el) => {
    const r = rows.find((x) => x.kind === el.dataset.kind && x.id === el.dataset.id);
    el.addEventListener("click", (e) => {
      if (e.target.closest('[data-act="pay"]')) {
        if (r.kind === "sale")
          openPaymentModal("sale", r.id, `${r.name} — still to receive ${money(r.bal)}`, r.bal);
        else
          openPaymentModal("loan", r.id, `${r.name} — still to get back ${money(r.bal)}`, r.bal);
      } else if (r.kind === "loan") {
        openLoanDetail(r.id);
      } else {
        openSaleDetail(r.id);
      }
    });
  });
}
