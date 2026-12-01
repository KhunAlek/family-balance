import {executeRequestReceiptWrite} from './request-receipts.mjs';import {loadFinancialSnapshot} from '../../slice-b/src/d1-repository.mjs';import {activeObligationPayments, carryOverExpenseNames, CARRY_OVER_EXPENSES_KEY} from '../../slice-b/src/obligations.mjs';import {FinancialWriteValidationError,putConfigurationText,statement} from './write-protocol.mjs';import {addDays,isoDate,compareDates,bangkokBusinessDate} from '../../slice-b/src/dates.mjs';
export const FIXED_EXPENSE_ACTIONS=new Set(['addFixedExpense','editFixedExpense','deactivateFixedExpense','reactivateFixedExpense']);const fail=m=>{throw new FinancialWriteValidationError(m)};const primary=db=>typeof db.withSession==='function'?db.withSession('first-primary'):db;
function validDate(v){if(typeof v!=='string'||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(v)||new Date(v+'T00:00:00Z').toISOString().slice(0,10)!==v)fail('A valid effective date is required.');return v}function validName(v){v=typeof v==='string'?v.trim().replace(/\s+/g,' '):'';if(!v||v.length>120)fail('Fixed-expense name is required.');return v}function amount(v){const n=Number(v),s=Math.round(n*100);if(!Number.isFinite(n)||n<=0||!Number.isSafeInteger(s)||Math.abs(n*100-s)>1e-6)fail('Enter a positive amount with at most two decimal places.');return s}
function due(y,m,d){const last=new Date(Date.UTC(y,m,0)).getUTCDate();return `${y}-${String(m).padStart(2,'0')}-${String(Math.min(d,last)).padStart(2,'0')}`}
export function fixedOccurrenceDates(def,start,next){if(!def.active||!start||!next||next<=start)return[];const out=[];if(def.recurrence_type==='weekly'){for(let x=start;x<next;x=isoDate(addDays(x,1))){const weekday=new Date(x+'T00:00:00Z').getUTCDay()||7;if(weekday===Number(def.due_weekday)&&(!def.start_date||x>=def.start_date))out.push(x)}return out}const s=new Date(start+'T00:00:00Z'),e=new Date(isoDate(addDays(next,-1))+'T00:00:00Z');for(let y=s.getUTCFullYear();y<=e.getUTCFullYear();y++)for(const m of def.recurrence_type==='yearly'?[Number(def.due_month)]:Array.from({length:12},(_,i)=>i+1)){const x=due(y,m,Number(def.due_day));if(x>=start&&x<next&&(!def.start_date||x>=def.start_date))out.push(x)}return out.sort()}
function semantic(action, p, defaultDate) {
  if (!FIXED_EXPENSE_ACTIONS.has(action)) fail('Unsupported fixed-expense action.');
  const common = { name: validName(p.name), effectiveDate: validDate(p.effectiveDate || defaultDate) };
  if (!['addFixedExpense', 'editFixedExpense'].includes(action)) return common;
  const recurrenceType = p.recurrenceType;
  if (!['weekly', 'monthly', 'yearly'].includes(recurrenceType)) fail('Choose weekly, monthly or yearly recurrence.');
  const dueDay = recurrenceType === 'weekly' ? null : Number(p.dueDay);
  const dueMonth = recurrenceType === 'yearly' ? Number(p.dueMonth) : null;
  const dueWeekday = recurrenceType === 'weekly' ? Number(p.dueWeekday) : null;
  if ((dueDay !== null && (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31)) ||
      (dueMonth !== null && (!Number.isInteger(dueMonth) || dueMonth < 1 || dueMonth > 12)) ||
      (dueWeekday !== null && (!Number.isInteger(dueWeekday) || dueWeekday < 1 || dueWeekday > 7))) {
    fail('Choose a valid due schedule.');
  }
  if (p.carryOverUnpaid !== undefined && typeof p.carryOverUnpaid !== 'boolean') {
    fail('Choose Yes or No for carry-over.');
  }
  return {
    ...common, amountSatang: amount(p.amount), recurrenceType, dueDay, dueMonth, dueWeekday,
    amountType: p.amountType === 'Variable' ? 'Variable' : 'Fixed',
    ...(p.carryOverUnpaid === undefined ? {} : { carryOverUnpaid: p.carryOverUnpaid }),
  };
}
function fixedExpenseRows(snapshot) {
  const payments = activeObligationPayments(snapshot);
  const carryOver = carryOverExpenseNames(snapshot);
  return {
    definitions: snapshot.obligations.map(row => ({ ...row, carryOverUnpaid: carryOver.has(row.name) })),
    occurrences: snapshot.obligationOccurrences.map(row => ({
      ...row,
      paid_satang: payments.filter(payment => payment.occurrence_id === row.occurrence_id ||
        (!payment.occurrence_id && payment.obligation_name === row.obligation_name &&
          payment.occurrence_due_date === row.due_date))
        .reduce((sum, payment) => sum + Number(payment.actual_amount_satang), 0),
    })),
  };
}
function changed(old,def){return !old||['expected_amount_satang','due_day','due_month','due_weekday','amount_type','recurrence_type','active'].some(k=>(old[k]??null)!==(def[k]??null))}
function impact(x,s,action,cycle,today,token='preview'){const old=x.definitions.find(d=>d.name===s.name),all=x.occurrences.filter(o=>o.obligation_name===s.name),current=all.filter(o=>o.cycle_start===cycle.current_cycle_start),boundaryKnown=!!cycle.next_salary_date,expired=boundaryKnown&&compareDates(today,cycle.next_salary_date)>=0;let def=old?{...old}:{name:s.name,category:null,due_type:'Day of month',legacy_paid_this_month:0};if(action==='addFixedExpense'||action==='editFixedExpense')Object.assign(def,{expected_amount_satang:s.amountSatang,due_day:s.dueDay,due_weekday:s.dueWeekday,amount_type:s.amountType,recurrence_type:s.recurrenceType,due_month:s.dueMonth,start_date:old?.start_date||s.effectiveDate,active:1});else def.active=action==='reactivateFixedExpense'?1:0;const replaces=action==='deactivateFixedExpense'?current.filter(o=>Number(o.paid_satang)===0):(boundaryKnown&&!expired&&changed(old,def)?current.filter(o=>Number(o.paid_satang)===0):[]);const retained=all.filter(o=>!replaces.some(r=>r.occurrence_id===o.occurrence_id));const dates=action!=='deactivateFixedExpense'&&boundaryKnown&&!expired&&changed(old,def)?fixedOccurrenceDates(def,cycle.current_cycle_start,cycle.next_salary_date):[];const created=dates.map(d=>({occurrence_id:`${token}:occ:${d}`,obligation_name:def.name,due_date:d,expected_amount_satang:def.expected_amount_satang,amount_type:def.amount_type,cycle_start:cycle.current_cycle_start,category:def.category}));return{old,def,boundaryKnown,expired,current,replaced:replaces,retained,created,commitmentImpactKnown:action==='deactivateFixedExpense'||boundaryKnown&&!expired}}
export async function getFixedExpenses(db, h = 'family') {
  return { ok: true, ...fixedExpenseRows(await loadFinancialSnapshot(db, h)) };
}

export async function previewFixedExpense(db, payload, h = 'family', nowIso = new Date().toISOString()) {
  const today = bangkokBusinessDate(new Date(nowIso));
  const values = semantic(payload.action, payload, today);
  const snapshot = await loadFinancialSnapshot(primary(db), h);
  const impactResult = impact(fixedExpenseRows(snapshot), values, payload.action, snapshot.salaryCycle, today);
  return {
    ok: true, action: payload.action, values, existing: impactResult.old || null,
    commitmentImpactKnown: impactResult.commitmentImpactKnown, retained: impactResult.retained,
    replaced: impactResult.replaced, created: impactResult.created,
  };
}

export async function executeFixedExpenseWrite(db, options) {
  const h = options.householdId || 'family';
  const today = bangkokBusinessDate(new Date(options.nowIso || Date.now()));
  const values = semantic(options.action, options.payload || {}, today);
  return executeRequestReceiptWrite(db, options, values, async ctx => {
    const cycle = ctx.snapshot.salaryCycle || {};
    if (!cycle.current_cycle_start || compareDates(values.effectiveDate, cycle.current_cycle_start) < 0 ||
        compareDates(values.effectiveDate, today) > 0) {
      fail('Effective date must be within the current salary cycle and not in the future.');
    }
    const i = impact(fixedExpenseRows(ctx.snapshot), values, options.action, cycle, today, ctx.writeToken);
    if (options.action === 'addFixedExpense' && i.old) fail('A fixed expense with this name already exists.');
    if (options.action !== 'addFixedExpense' && !i.old) fail('Fixed expense was not found.');
    if (options.action === 'editFixedExpense' && changed(i.old, i.def) && i.current.some(row => Number(row.paid_satang) > 0)) {
      fail('A paid or partially paid occurrence cannot be changed or removed.');
    }
    const statements = [];
    if (i.old) {
      statements.push(statement(
        'UPDATE obligations SET expected_amount_satang=?,due_day=?,due_weekday=?,amount_type=?,active=?,recurrence_type=?,due_month=? WHERE household_id=? AND name=?',
        i.def.expected_amount_satang, i.def.due_day, i.def.due_weekday, i.def.amount_type,
        i.def.active, i.def.recurrence_type, i.def.due_month, h, values.name
      ));
    } else {
      statements.push(statement(
        'INSERT INTO obligations(household_id,name,expected_amount_satang,due_type,due_day,category,amount_type,legacy_paid_this_month,active,recurrence_type,due_month,start_date,due_weekday) VALUES(?,?,?,?,?,?,?,0,?,?,?,?,?)',
        h, i.def.name, i.def.expected_amount_satang, i.def.due_type, i.def.due_day, i.def.category,
        i.def.amount_type, i.def.active, i.def.recurrence_type, i.def.due_month, i.def.start_date, i.def.due_weekday
      ));
    }
    const carryOverUnpaid = values.carryOverUnpaid ?? i.old?.carryOverUnpaid ?? false;
    if (carryOverUnpaid !== (i.old?.carryOverUnpaid ?? false)) {
      const names = carryOverExpenseNames(ctx.snapshot);
      if (carryOverUnpaid) names.add(values.name);
      else names.delete(values.name);
      statements.push(putConfigurationText(h, CARRY_OVER_EXPENSES_KEY, JSON.stringify([...names].sort())));
    }
    for (const row of i.replaced) {
      statements.push(statement('DELETE FROM obligation_occurrences WHERE occurrence_id=?', row.occurrence_id));
    }
    for (const row of i.created) {
      statements.push(statement(
        'INSERT INTO obligation_occurrences(occurrence_id,household_id,obligation_name,due_date,expected_amount_satang,amount_type,cycle_start,category) VALUES(?,?,?,?,?,?,?,?)',
        row.occurrence_id, h, row.obligation_name, row.due_date, row.expected_amount_satang, row.amount_type, row.cycle_start, row.category
      ));
    }
    return {
      statements, response: {
        fixedExpense: { ...i.def, carryOverUnpaid }, commitmentImpactKnown: i.commitmentImpactKnown,
        retained: i.retained, replaced: i.replaced, created: i.created,
      },
    };
  });
}
