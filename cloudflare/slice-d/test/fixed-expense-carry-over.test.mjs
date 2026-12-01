import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createSeededSqliteD1, SqliteD1Adapter } from '../../slice-c/test/sqlite-d1.mjs';
import { executeFixedExpenseWrite, getFixedExpenses, previewFixedExpense } from '../../slice-c/src/fixed-expenses.mjs';
import { executeIncomeReceipt } from '../../slice-c/src/other-income.mjs';
import { executeObligationPayment } from '../../slice-c/src/obligation-payment.mjs';
import { executeRevisionClaimWrite, StaleFinancialWriterError } from '../../slice-c/src/write-protocol.mjs';
import { planFinancialWrite } from '../../slice-c/src/write-actions.mjs';
import { loadFinancialSnapshot } from '../../slice-b/src/d1-repository.mjs';
import { buildPlanningState } from '../../slice-b/src/planning.mjs';
import { CARRIED_OCCURRENCES_KEY, CARRY_OVER_EXPENSES_KEY } from '../../slice-b/src/obligations.mjs';
import { buildPortableBackup, verifyPortableBackup } from '../src/backup.mjs';
import { buildRestoreSql } from '../tools/portable-restore.mjs';
import { executeTransactionManagementCommit } from '../src/transaction-management-protocol.mjs';
import { obligationEligibility, buildObligationPreview, buildObligationReplacement } from '../src/obligation-payment-management.mjs';

const day = date => date + 'T07:00:00.000Z';
const actorEmail = 'alex@example.com';
const recovered = ['14', '21', '28'].map(date => 'november-' + date);
const definition = { amount: 100, recurrenceType: 'monthly', dueDay: 20, amountType: 'Fixed' };
const firstBoundary = '2026-12-31';

function fixture(t) {
  const f = createSeededSqliteD1();
  t.after(() => f.raw.close());
  const migrations = new URL('../migrations/', import.meta.url);
  for (const file of fs.readdirSync(migrations).filter(file => Number(file.slice(0, 4)) >= 6).sort()) {
    f.raw.exec(fs.readFileSync(new URL(file, migrations), 'utf8'));
  }
  f.raw.exec(`
    UPDATE salary_cycle_state SET current_cycle_start='2026-11-30',next_salary_date='2026-12-31';
    INSERT INTO balance_history(household_id,business_date,sheet_order,alex_balance_satang,olga_balance_satang)
    VALUES('family','2026-12-01',9000000,2000000,2000000);
    INSERT INTO obligations(household_id,name,expected_amount_satang,due_type,category,amount_type,recurrence_type,due_weekday)
    VALUES('family','Example allowance',20000,'Day of month',NULL,'Fixed','weekly',6);
  `);
  const append = f.raw.prepare(`INSERT INTO obligation_occurrences(
    occurrence_id,household_id,obligation_name,due_date,expected_amount_satang,amount_type,cycle_start
  ) VALUES(?,'family','Example allowance',?,20000,'Fixed','2026-10-30')`);
  for (const id of recovered) append.run(id, '2026-11-' + id.slice(-2));
  f.raw.prepare("INSERT INTO configuration(household_id,config_key,value_text) VALUES('family',?,?)")
    .run(CARRIED_OCCURRENCES_KEY, JSON.stringify(recovered));
  return f;
}

function save(db, name, { action = 'addFixedExpense', date = '2026-12-01', ...overrides } = {}) {
  return executeFixedExpenseWrite(db, {
    action, actorEmail, nowIso: day(date),
    payload: { ...definition, name, requestId: action + '-' + name.replaceAll(' ', '-'), effectiveDate: date, ...overrides },
  });
}

function salary(db, date, requestId, { source = 'Alex Salary', ...extra } = {}) {
  return executeIncomeReceipt(db, {
    action: 'incomeReceipt', actorEmail, nowIso: day(date), ...extra,
    payload: { date, requestId, incomeSource: source, incomeAlexAmount: 25000 },
  });
}

function nextSalary(db, date, nextSalaryDate) {
  return executeRevisionClaimWrite(db, {
    action: 'setNextSalaryDate', actorEmail, nowIso: day(date), payload: { nextSalaryDate }, planWrite: planFinancialWrite,
  });
}

function pay(db, name, occurrenceDueDate, date, amount, requestId) {
  return executeObligationPayment(db, {
    action: 'obligationPayment', actorEmail, nowIso: day(date),
    payload: { requestId, obligationName: name, occurrenceDueDate, date, amount, sourceAccount: 'Alex', paymentStatus: 'Partial' },
  });
}

const stored = (raw, key) => JSON.parse(raw.prepare('SELECT value_text FROM configuration WHERE config_key=?').get(key)?.value_text || '[]');
const rows = (raw, name) => raw.prepare('SELECT * FROM obligation_occurrences WHERE obligation_name=? ORDER BY due_date').all(name);
const planning = async (db, date) => buildPlanningState(await loadFinancialSnapshot(db), date);
const carriedItems = state => state.fixedObligations.remainingItems.filter(item => item.recoveredOccurrenceId);
const outstanding = (state, id) => state.fixedObligations.items.find(item => item.recoveredOccurrenceId === id).remainingAmount;

test('create and edit persist the explicit setting, preserve paid occurrences, and replay safely', async t => {
  const { db, raw } = fixture(t);
  const name = 'Setting plan';
  const added = await save(db, name);
  assert.equal(added.fixedExpense.carryOverUnpaid, false);
  const [occurrence] = rows(raw, name);
  await pay(db, name, occurrence.due_date, '2026-12-02', 25, 'setting-partial');
  const edit = { ...definition, name, action: 'editFixedExpense', effectiveDate: '2026-12-02', carryOverUnpaid: true };
  const preview = await previewFixedExpense(db, edit, 'family', day('2026-12-02'));
  assert.equal(preview.existing.carryOverUnpaid, false);
  assert.equal(preview.values.carryOverUnpaid, true);
  assert.deepEqual(preview.replaced, []);
  assert.deepEqual(preview.created, []);
  const options = { action: edit.action, date: '2026-12-02', carryOverUnpaid: true };
  assert.deepEqual(await save(db, name, options), await save(db, name, options));
  await assert.rejects(save(db, name, { ...options, carryOverUnpaid: false }), /different details/);
  await assert.rejects(save(db, name, { ...options, requestId: 'invalid-setting', carryOverUnpaid: 'yes' }), /Choose Yes or No/);
  await save(db, name, { action: edit.action, date: '2026-12-02', requestId: 'old-client' });
  assert.equal((await getFixedExpenses(db)).definitions.find(row => row.name === name).carryOverUnpaid, true);
  assert.deepEqual(rows(raw, name), [occurrence]);
  assert.deepEqual(stored(raw, CARRY_OVER_EXPENSES_KEY), [name]);
});

test('cycle transitions retain only eligible remainders, preserve November, and keep each cycle separately payable', async t => {
  const { db, raw } = fixture(t);
  await save(db, 'Open plan', { carryOverUnpaid: true });
  await save(db, 'Partial plan', { carryOverUnpaid: true });
  await save(db, 'Paid plan', { carryOverUnpaid: true });
  await save(db, 'Unused fuel', { carryOverUnpaid: false });
  const [open] = rows(raw, 'Open plan');
  const [partial] = rows(raw, 'Partial plan');
  await pay(db, 'Partial plan', partial.due_date, '2026-12-20', 25, 'prior-partial');
  await pay(db, 'Paid plan', rows(raw, 'Paid plan')[0].due_date, '2026-12-20', 100, 'prior-full');
  const paid = raw.prepare('SELECT * FROM obligation_payments ORDER BY payment_id').all();
  const beforeBoundary = await salary(db, '2026-12-28', 'salary-within', { source: 'Olga Salary' });
  assert.equal(beforeBoundary.salaryCycleAdvanced, false);
  assert.deepEqual(stored(raw, CARRIED_OCCURRENCES_KEY), recovered);
  const advanced = await salary(db, firstBoundary, 'first-boundary');
  assert.equal(advanced.salaryCycleAdvanced, true);
  assert.deepEqual(await salary(db, firstBoundary, 'first-boundary'), advanced);
  assert.equal(raw.prepare('SELECT next_salary_date FROM salary_cycle_state').get().next_salary_date, null);
  assert.equal((await salary(db, firstBoundary, 'second-salary-same-day', { source: 'Olga Salary' })).salaryCycleAdvanced, false);
  assert.deepEqual(new Set(stored(raw, CARRIED_OCCURRENCES_KEY)), new Set([...recovered, open.occurrence_id, partial.occurrence_id]));
  assert.deepEqual(raw.prepare('SELECT * FROM obligation_payments ORDER BY payment_id').all(), paid);

  await nextSalary(db, firstBoundary, '2027-01-31');
  const state = await planning(db, firstBoundary);
  assert.equal(outstanding(state, open.occurrence_id), 100);
  assert.equal(outstanding(state, partial.occurrence_id), 75);
  assert.deepEqual(carriedItems(state).filter(item => recovered.includes(item.recoveredOccurrenceId)).map(item => item.remainingAmount), [200, 200, 200]);
  const current = state.fixedObligations.items.find(item => item.name === 'Open plan' && item.dueDate === '2027-01-20');
  assert.equal(current.remainingAmount, 100);
  assert.equal(current.recoveredOccurrenceId, undefined);

  await save(db, 'Open plan', { action: 'editFixedExpense', date: firstBoundary, carryOverUnpaid: false });
  const afterDisable = await planning(db, firstBoundary);
  assert.equal(outstanding(afterDisable, open.occurrence_id), 100);
  await pay(db, 'Open plan', open.due_date, '2027-01-20', 25, 'carried-partial');
  await pay(db, 'Open plan', current.dueDate, '2027-01-20', 10, 'current-separate');
  await pay(db, 'Paid plan', '2027-01-20', '2027-01-20', 100, 'second-cycle-fully-paid');
  const afterPayments = await planning(db, '2027-01-20');
  assert.equal(outstanding(afterPayments, open.occurrence_id), 75);
  assert.equal(afterPayments.fixedObligations.items.find(item => item.occurrenceKey === current.occurrenceKey).remainingAmount, 90);
  const secondPartial = rows(raw, 'Partial plan')[1];
  assert.equal((await salary(db, '2027-01-31', 'next-boundary')).salaryCycleAdvanced, true);
  await nextSalary(db, '2027-01-31', '2027-02-28');
  const later = await planning(db, '2027-01-31');
  const ids = carriedItems(later).map(item => item.recoveredOccurrenceId);
  assert.deepEqual(new Set(ids), new Set([...recovered, open.occurrence_id, partial.occurrence_id, secondPartial.occurrence_id]));
  assert.equal(ids.length, 6);
  assert.deepEqual(rows(raw, 'Open plan')[0], open);
  assert.deepEqual(rows(raw, 'Partial plan')[0], partial);
});

test('a qualifying receipt retains existing commitments when the scheduled boundary is missing', async t => {
  const { db, raw } = fixture(t);
  await save(db, 'Unscheduled boundary plan', { carryOverUnpaid: true });
  const [item] = rows(raw, 'Unscheduled boundary plan');
  raw.exec(`
    UPDATE salary_cycle_state SET next_salary_date=NULL;
    INSERT INTO salary_cycle_sources VALUES('family','2026-11-30','Alex Salary');
  `);
  assert.equal((await salary(db, firstBoundary, 'unscheduled-boundary')).salaryCycleAdvanced, true);
  assert.deepEqual(new Set(stored(raw, CARRIED_OCCURRENCES_KEY)), new Set([...recovered, item.occurrence_id]));
  assert.equal(raw.prepare('SELECT next_salary_date FROM salary_cycle_state').get().next_salary_date, null);
});

test('activation of carry-over and a salary boundary roll back together on failure or stale revision', async t => {
  const { db, raw } = fixture(t);
  await save(db, 'Atomic plan', { carryOverUnpaid: true });
  const [item] = rows(raw, 'Atomic plan');
  const closingFacts = () => [
    raw.prepare('SELECT * FROM salary_cycle_state').get(),
    raw.prepare('SELECT * FROM salary_receipt_parents').all(),
    raw.prepare('SELECT * FROM weekly_snapshots').all(),
    raw.prepare('SELECT * FROM balance_history ORDER BY balance_row_id').all(),
    stored(raw, CARRIED_OCCURRENCES_KEY),
  ];
  const before = closingFacts();
  await assert.rejects(salary(db, firstBoundary, 'forced-salary', { testOnlyForcedFailure: true }), /forced_failure/);
  assert.deepEqual(closingFacts(), before);
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const stale = salary(db, firstBoundary, 'stale-salary', {
    testOnlyBeforeBatch: async () => { paused.resolve(); await resume.promise; },
  });
  const rejected = assert.rejects(stale, StaleFinancialWriterError);
  await paused.promise;
  try {
    await save(db, 'Atomic plan', { action: 'editFixedExpense', date: firstBoundary, carryOverUnpaid: false });
  } finally {
    resume.resolve();
  }
  await rejected;
  assert.deepEqual(closingFacts(), before);
  assert.equal((await salary(db, firstBoundary, 'stale-salary')).salaryCycleAdvanced, true);
  assert.ok(!stored(raw, CARRIED_OCCURRENCES_KEY).includes(item.occurrence_id));
});

test('a paid carry-over reopens under correction or reversal and survives a portable backup and reload', async t => {
  const { db, raw } = fixture(t);
  await save(db, 'Payment plan', { carryOverUnpaid: true });
  const [item] = rows(raw, 'Payment plan');
  await salary(db, firstBoundary, 'payment-boundary');
  await nextSalary(db, firstBoundary, '2027-01-31');
  const date = '2027-01-02';
  const before = await planning(db, firstBoundary);
  const result = await pay(db, item.obligation_name, item.due_date, date, 100, 'pay-carried');
  const paid = await planning(db, date);
  assert.equal(outstanding(paid, item.occurrence_id), 0);
  assert.equal(paid.operationalCash, before.operationalCash - 100);
  assert.equal(paid.commitments.requiredOutstanding, before.commitments.requiredOutstanding - 100);
  assert.equal(paid.availableToSpend, before.availableToSpend);
  assert.equal(raw.prepare('SELECT occurrence_id FROM obligation_payments WHERE payment_id=?').get(result.writeToken + ':obligation').occurrence_id, item.occurrence_id);
  const manage = (operation, baseRevision, terminalVersionId, semanticPayload) =>
    executeTransactionManagementCommit(db, {
      requestId: 'manage-' + operation, logicalTransactionId: result.logicalTransactionId,
      operation, baseRevision, terminalVersionId, semanticPayload,
    }, {
      actorEmail, nowIso: day(date), eligibility: obligationEligibility,
      buildPreview: buildObligationPreview, buildReplacement: buildObligationReplacement,
    });
  const corrected = await manage('corrected', result.revision, result.writeToken + ':obligation-version', {
    reasonCode: 'amount', businessDate: date, occurrenceId: item.occurrence_id,
    allocations: [{ account: 'Alex', amountSatang: 4000 }], paymentStatus: 'Partial',
  });
  assert.equal(outstanding(await planning(db, date), item.occurrence_id), 60);
  const deleted = await manage('deleted', corrected.revision, corrected.terminalVersionId, { reasonCode: 'entered_by_mistake' });
  assert.equal(outstanding(await planning(db, date), item.occurrence_id), 100);
  const restored = await manage('restored', deleted.revision, deleted.terminalVersionId, { reasonCode: 'restore' });
  assert.equal(outstanding(await planning(db, date), item.occurrence_id), 60);
  await manage('undone', restored.revision, restored.terminalVersionId, { reasonCode: 'undo' });
  assert.equal(outstanding(await planning(db, date), item.occurrence_id), 100);

  const { json } = await buildPortableBackup(db, { environment: 'test', createdAt: day(date) });
  const backup = JSON.parse(json);
  assert.equal(await verifyPortableBackup(backup), true);
  const restoredRaw = new DatabaseSync(':memory:');
  t.after(() => restoredRaw.close());
  restoredRaw.exec('PRAGMA foreign_keys=ON');
  restoredRaw.exec(await buildRestoreSql(backup, { includeSchema: true }));
  const restoredDb = new SqliteD1Adapter(restoredRaw);
  assert.deepEqual(await planning(restoredDb, date), await planning(db, date));
  assert.deepEqual(stored(restoredRaw, CARRY_OVER_EXPENSES_KEY), ['Payment plan']);
  assert.deepEqual(stored(restoredRaw, CARRIED_OCCURRENCES_KEY), stored(raw, CARRIED_OCCURRENCES_KEY));
  assert.deepEqual(restoredRaw.prepare('PRAGMA foreign_key_check').all(), []);
});
