import test from 'node:test';
import assert from 'node:assert/strict';
import { RelationalDatabase } from '../src/database.js';

function setup() {
  const db = new RelationalDatabase();
  const txView = db.begin();
  return { db, txId: txView.id };
}

test('seed is valid and contains the designed cycles', () => {
  const db = new RelationalDatabase();
  const tx = db.requireTransaction(db.begin().id);
  const report = tx.validateRows(db.committed);
  assert.equal(report.valid, true, JSON.stringify(report.violations, null, 2));
  assert.equal(db.committedSnapshot().totalRows, 20);
});

test('employee reference cycle is traversed once and detected as an SCC cycle', () => {
  const { db, txId } = setup();
  const view = db.requestDelete(txId, { table: 'employees', id: 'emp-o' });
  const plan = view.plan;

  assert.deepEqual(
    [...plan.pendingNodes.map((node) => node.id)].sort(),
    ['employees:emp-o', 'employees:emp-uro'],
  );
  assert.equal(plan.counts.pendingNodes, 2);
  assert.ok(plan.counts.duplicateHits >= 1);
  assert.ok(plan.counts.cycles >= 1);
  assert.ok(plan.edges.some((edge) => edge.inCycle && edge.from === 'employees:emp-o'));
  assert.ok(plan.edges.some((edge) => edge.inCycle && edge.to === 'employees:emp-o'));

  const uniquePhysicalSteps = new Set(plan.physicalOrder);
  assert.equal(uniquePhysicalSteps.size, plan.physicalOrder.length);
});

test('comment row cycle produces exactly three unique deletions', () => {
  const { db, txId } = setup();
  const view = db.requestDelete(txId, { table: 'comments', id: 'cmt-a' });
  const ids = planIds(view.plan);

  assert.deepEqual(ids.sort(), ['comments:cmt-a', 'comments:cmt-b', 'comments:cmt-c']);
  assert.equal(view.plan.counts.pendingNodes, 3);
  assert.equal(view.plan.physicalOrder.length, 3);
  assert.ok(view.plan.duplicateEvents.some((event) => event.to === 'comments:cmt-a'));

  const result = db.commit(txId);
  assert.equal(result.ok, true);
  assert.equal(db.committed.comments.length, 0);
  assert.equal(result.events.length, 3);
  assert.equal(new Set(result.events.map((event) => event.nodeId)).size, 3);
});

test('deferred department-head FK fails at commit and retains every record', () => {
  const db = new RelationalDatabase();
  const txId = db.begin().id;
  const before = db.committedSnapshot();

  const view = db.requestDelete(txId, { table: 'employees', id: 'emp-ice' });
  assert.equal(view.plan.counts.pendingNodes, 3);
  assert.ok(view.plan.blockers.some((blocker) => blocker.constraint === 'fk_department_head'));

  const result = db.commit(txId);
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'validation');
  assert.equal(result.rolledBack, true);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].constraint, 'fk_department_head');
  assert.equal(result.committed.version, before.version);
  assert.deepEqual(result.committed.counts, before.counts);
  assert.ok(result.committed.rows.employees.some((row) => row.id === 'emp-ice'));
  assert.ok(result.committed.rows.employees.some((row) => row.id === 'emp-bao'));
  assert.ok(result.committed.rows.employees.some((row) => row.id === 'emp-chen'));
  assert.equal(db.transactions.has(txId), false);
});

test('SET NULL action preserves task and clears owner', () => {
  const { db, txId } = setup();
  db.requestDelete(txId, { table: 'employees', id: 'emp-mu' });
  const result = db.commit(txId);

  assert.equal(result.ok, true);
  const task4 = db.committed.tasks.find((row) => row.id === 'task-4');
  assert.equal(task4.owner_id, null);
  assert.ok(db.committed.tasks.some((row) => row.id === 'task-4'));
  assert.equal(db.committed.employees.length, 6);
});

test('complete department cascade passes deferred validation and commits atomically', () => {
  const { db, txId } = setup();
  const view = db.requestDelete(txId, { table: 'departments', id: 'dep-alpine' });

  assert.equal(view.plan.counts.pendingNodes, 7);
  assert.equal(view.plan.blockers.length, 0);
  assert.equal(view.plan.violations, undefined);

  const result = db.commit(txId);
  assert.equal(result.ok, true);
  assert.equal(result.version, 2);
  assert.equal(db.committed.departments.length, 2);
  assert.equal(db.committed.employees.length, 4);
  assert.equal(db.committed.projects.length, 2);
  assert.equal(db.committed.tasks.length, 2);
  assert.equal(db.committedSnapshot().totalRows, 13);

  const deletedIds = result.plan.pendingNodes.map((node) => node.id);
  for (const nodeId of deletedIds) {
    const [table, id] = nodeId.split(':');
    assert.equal(db.committed[table].some((row) => String(row.id) === id), false);
  }
});

test('simulated crash after two shadow deletions rolls back the entire deletion', () => {
  const db = new RelationalDatabase();
  const txId = db.begin().id;
  const before = db.committedSnapshot();
  db.requestDelete(txId, { table: 'departments', id: 'dep-loop' });

  const result = db.commit(txId, { crashAfterDelete: 2 });

  assert.equal(result.ok, false);
  assert.equal(result.kind, 'crash');
  assert.equal(result.crashed, true);
  assert.equal(result.rolledBack, true);
  assert.equal(result.crash.partialEvents.length, 2);
  assert.equal(result.recovery.discardedShadowWrites, 2);
  assert.equal(result.committed.version, before.version);
  assert.deepEqual(result.committed.counts, before.counts);

  // Direct source-of-truth read, independent of the response payload.
  const after = db.committedSnapshot();
  assert.equal(after.version, 1);
  assert.equal(after.totalRows, 20);
  assert.ok(after.rows.departments.some((row) => row.id === 'dep-loop'));
  assert.ok(after.rows.employees.some((row) => row.id === 'emp-o'));
  assert.ok(after.rows.employees.some((row) => row.id === 'emp-uro'));
  assert.equal(db.transactions.has(txId), false);
});

test('immediate mode rejects a statement that leaves an immediate FK violation', () => {
  const { db, txId } = setup();
  db.setConstraintMode(txId, {
    constraint: 'fk_department_head',
    mode: 'IMMEDIATE',
  });

  assert.throws(
    () => db.requestDelete(txId, { table: 'employees', id: 'emp-ice' }),
    (error) => error.code === 'CONSTRAINT_VIOLATION' && error.violations.length === 1,
  );

  const tx = db.getTransaction(txId);
  assert.equal(tx.roots.length, 0);
  assert.ok(db.committed.employees.some((row) => row.id === 'emp-ice'));
});

test('empty commit is a no-op and does not advance the version', () => {
  const { db, txId } = setup();
  const result = db.commit(txId);
  assert.equal(result.ok, true);
  assert.equal(result.noop, true);
  assert.equal(result.version, 1);
  assert.equal(db.version, 1);
});

test('non-deferrable constraints cannot be switched to DEFERRED by name', () => {
  const { db, txId } = setup();
  assert.throws(
    () => db.setConstraintMode(txId, {
      constraint: 'fk_project_department',
      mode: 'DEFERRED',
    }),
    (error) => error.status === 400 && error.code === 'CONSTRAINT_NOT_DEFERRABLE',
  );
  assert.throws(
    () => db.setConstraintMode(txId, { constraint: 'fk_missing', mode: 'DEFERRED' }),
    (error) => error.status === 400 && error.code === 'UNKNOWN_CONSTRAINT',
  );
});

test('rollback discards the pending graph without changing committed data', () => {
  const { db, txId } = setup();
  db.requestDelete(txId, { table: 'comments', id: 'cmt-a' });
  const before = db.committedSnapshot();

  const result = db.rollback(txId);
  assert.equal(result.rolledBack, true);
  assert.equal(result.committed.version, before.version);
  assert.equal(db.committed.comments.length, 3);
  assert.equal(db.transactions.has(txId), false);
});

function planIds(plan) {
  return plan.pendingNodes.map((node) => node.id);
}
