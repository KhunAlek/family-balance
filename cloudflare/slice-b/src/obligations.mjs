import { addDays, compareDates, isoDate, monthPeriod, parseIsoDate } from './dates.mjs';

const round2 = value => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const thb = satang => Number(satang || 0) / 100;

function dueDateForMonth(obligation, monthDate) {
  if (obligation.due_type === 'Payday') return null;
  if (obligation.due_type !== 'Day of month') return null;
  const day = Number(obligation.due_day || 0);
  if (!day) return null;
  const d = parseIsoDate(isoDate(monthDate));
  const maxDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  const clamped = Math.min(Math.max(day, 1), maxDay);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), clamped));
}

export function enumerateObligationOccurrences(obligations, cycleStart, nextSalaryDate) {
  const start = parseIsoDate(cycleStart);
  const next = parseIsoDate(nextSalaryDate);
  const end = addDays(next, -1);
  if (!start || !next || next <= start) return [];
  const occurrences = [];

  for (const obligation of obligations || []) {
    const name = String(obligation.name || '').trim();
    if (!name) continue;
    if (obligation.recurrence_type === 'weekly') {
      for (let due = new Date(start); due < next; due = addDays(due, 1)) {
        const weekday = due.getUTCDay() || 7;
        if (weekday === Number(obligation.due_weekday) && (!obligation.start_date || isoDate(due) >= obligation.start_date)) occurrences.push({ obligation, name, dueDate: new Date(due) });
      }
      continue;
    }
    if (obligation.due_type === 'Payday') {
      occurrences.push({ obligation, name, dueDate: new Date(start) });
      continue;
    }
    let cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
    const finalMonth = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));
    while (cursor <= finalMonth) {
      const due = dueDateForMonth(obligation, cursor);
      if (due && due >= start && due <= end) occurrences.push({ obligation, name, dueDate: due });
      cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
    }
  }

  return occurrences.sort((a, b) => a.dueDate - b.dueDate || a.name.localeCompare(b.name));
}

export function activeObligationPayments(snapshot) {
  const versions=new Map((snapshot.logicalTransactionVersions||[]).map(row=>[String(row.version_id),row]));
  const claimed=new Set(),terminal=new Set();
  for(const component of snapshot.logicalTransactionComponents||[])if(component.component_kind==='obligation_payment'){claimed.add(String(component.component_id));const tx=(snapshot.logicalTransactions||[]).find(row=>String(row.terminal_version_id)===String(component.version_id));if(tx?.lifecycle_status==='active'&&versions.get(String(component.version_id))?.kind==='obligation_payment')terminal.add(String(component.component_id));}
  return (snapshot.obligationPayments||[]).filter(payment=>!claimed.has(String(payment.payment_id))||terminal.has(String(payment.payment_id)));
}

function buildPaymentIndex(snapshot, asOfDate) {
  const index = new Map();
  const limit = isoDate(asOfDate);
  for (const payment of activeObligationPayments(snapshot)) {
    const paymentDate = isoDate(payment.payment_date);
    if (!paymentDate || (limit && paymentDate > limit)) continue;
    const name = String(payment.obligation_name || '').trim();
    const dueDate = isoDate(payment.occurrence_due_date);
    if (!name || !dueDate) continue;
    const key = `${name}|${dueDate}`;
    const entry = index.get(key) || { paid: 0 };
    entry.paid += thb(payment.actual_amount_satang);
    const status=String(payment.payment_status||'').trim().toLowerCase();
    const occurrence=(snapshot.obligationOccurrences||[]).find(item=>String(item.occurrence_id)===String(payment.occurrence_id));
    const obligation=(snapshot.obligations||[]).find(item=>item.name===name);
    const variable=String(occurrence?.amount_type||obligation?.amount_type||'').toLowerCase()==='variable';
    if(status==='final'||(!status&&variable))entry.final=true;
    index.set(key, entry);
  }
  return index;
}

export const CARRY_OVER_EXPENSES_KEY = 'fixed_expenses_carry_over';
export const CARRIED_OCCURRENCES_KEY = 'recovered_fixed_occurrence_ids';

function configuredSet(value) {
  try {
    const entries = JSON.parse(value || '[]');
    return new Set(Array.isArray(entries) ? entries : []);
  } catch {
    return new Set();
  }
}

export function carryOverExpenseNames(snapshot) {
  return configuredSet(snapshot.config?.[CARRY_OVER_EXPENSES_KEY]);
}

export function selectCarriedOccurrences(snapshot, receiptDate) {
  const enabled = carryOverExpenseNames(snapshot);
  if (!snapshot.fixedExpenseEnabled || !enabled.size) return null;

  const cycle = snapshot.salaryCycle;
  const carried = configuredSet(snapshot.config?.[CARRIED_OCCURRENCES_KEY]);
  const previousSize = carried.size;
  // Use the actual closing boundary for this calculation, even without a scheduled date.
  const closing = { ...snapshot, salaryCycle: { ...cycle, next_salary_date: receiptDate } };
  const outstanding = new Set(
    remainingFixedObligations(closing, receiptDate, receiptDate).remainingItems
      .filter(item => enabled.has(item.name))
      .map(item => item.occurrenceKey)
  );
  for (const row of snapshot.obligationOccurrences || []) {
    if (row.cycle_start === cycle.current_cycle_start &&
        outstanding.has(`${row.obligation_name}|${row.due_date}`)) {
      carried.add(row.occurrence_id);
    }
  }
  return carried.size > previousSize ? [...carried].sort() : null;
}

export function remainingFixedObligations(snapshot, onDate, paymentsAsOfDate) {
  const cycle = snapshot.salaryCycle || {};
  const cycleStart = isoDate(cycle.current_cycle_start);
  const nextSalaryDate = isoDate(cycle.next_salary_date);
  if (!cycleStart || !nextSalaryDate || compareDates(nextSalaryDate, cycleStart) <= 0) {
    return { period: null, items: [], remainingItems: [], total: 0, cycleUnavailable: true, error: 'Salary cycle is unavailable.' };
  }

  const paymentIndex = buildPaymentIndex(snapshot, paymentsAsOfDate || onDate);
  const cutoverPeriod = String(snapshot.config?.obligation_payments_cutover_period || '').slice(0, 7);
  const migrationPaidPeriod = String(snapshot.salaryCycle?.salary_receipt_cutover_date || snapshot.config?.salary_receipt_cutover_date || '').slice(0, 7);
  const recoveredIds = configuredSet(snapshot.config?.[CARRIED_OCCURRENCES_KEY]);
  const occurrences = snapshot.fixedExpenseEnabled
    ? (snapshot.obligationOccurrences || [])
      .filter(row => row.cycle_start === cycleStart ||
        (row.cycle_start && row.cycle_start < cycleStart && recoveredIds.has(row.occurrence_id)))
      .map(row => ({
        obligation: {
          ...(snapshot.obligations || []).find(item => item.name === row.obligation_name),
          expected_amount_satang: row.expected_amount_satang,
          amount_type: row.amount_type,
          category: row.category,
        },
        name: row.obligation_name,
        dueDate: parseIsoDate(row.due_date),
        recoveredOccurrenceId: row.cycle_start < cycleStart ? row.occurrence_id : undefined,
      }))
    : enumerateObligationOccurrences(snapshot.obligations || [], cycleStart, nextSalaryDate);

  const items = occurrences.map(({ obligation, name, dueDate, recoveredOccurrenceId }) => {
    const due = isoDate(dueDate);
    const expected = thb(obligation.expected_amount_satang);
    const amountType = String(obligation.amount_type || '').toLowerCase() === 'variable' ? 'Variable' : 'Fixed';
    const payment = paymentIndex.get(`${name}|${due}`) || { paid: 0 };
    let paid = round2(payment.paid || 0);
    let legacyPaid = false;
    const period = monthPeriod(due);
    const legacyFlagApplies = Number(obligation.legacy_paid_this_month || 0) === 1 &&
      ((cutoverPeriod && period === cutoverPeriod) || (migrationPaidPeriod && period === migrationPaidPeriod));
    if (paid === 0 && legacyFlagApplies) {
      paid = expected;
      legacyPaid = true;
    }
    const finalPayment=payment.final===true;
    const remaining = finalPayment?0:round2(Math.max(expected - paid, 0));
    let status;
    if (remaining <= 0) status = 'Paid';
    else if (paid > 0) status = 'Partially paid';
    else if (due < isoDate(onDate)) status = 'Overdue';
    else if (due === isoDate(onDate)) status = 'Due today';
    else status = 'Upcoming';
    return {
      name,
      expectedAmount: round2(expected),
      paidAmount: round2(paid),
      remainingAmount: remaining,
      amountType,
      isFinalPayment: finalPayment||remaining<=0,
      estimateDifference: amountType === 'Variable' && (finalPayment||remaining<=0) ? round2(expected - paid) : null,
      dueType: obligation.due_type,
      dueDay: obligation.due_day,
      dueWeekday: obligation.due_weekday,
      dueDate: due,
      occurrenceKey: `${name}|${due}`,
      ...(recoveredOccurrenceId ? { recoveredOccurrenceId } : {}),
      status,
      legacyPaid
    };
  });

  const remainingItems = items.filter(item => item.remainingAmount > 0);
  return {
    period: `${cycleStart}..${isoDate(addDays(nextSalaryDate, -1))}`,
    items,
    remainingItems,
    total: round2(remainingItems.reduce((sum, item) => sum + item.remainingAmount, 0)),
    cycleUnavailable: false
  };
}
