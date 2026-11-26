import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server.js';
import { RelationalDatabase } from '../src/database.js';

async function withServer(run) {
  const server = createServer(new RelationalDatabase());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    await run(base);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}

async function postJson(base, path, body) {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  const data = await response.json();
  return { response, data };
}

test('HTTP API serves UI, state, deletion graph, validation failure, and retained snapshot', async () => {
  await withServer(async (base) => {
    const root = await fetch(`${base}/`);
    assert.equal(root.status, 200);
    assert.match(root.headers.get('content-type'), /text\/html/);
    const html = await root.text();
    assert.match(html, /事务内的待删除图/);
    assert.match(html, /失败后真实保留的记录/);

    const stateResponse = await fetch(`${base}/api/state`);
    const state = await stateResponse.json();
    assert.equal(state.committed.totalRows, 20);

    const created = await postJson(base, '/api/tx');
    assert.equal(created.response.status, 201);
    const txId = created.data.transaction.id;

    const deleted = await postJson(base, `/api/tx/${txId}/deletions`, {
      table: 'employees',
      id: 'emp-ice',
    });
    assert.equal(deleted.response.status, 200);
    assert.equal(deleted.data.transaction.plan.counts.pendingNodes, 3);

    const committed = await postJson(base, `/api/tx/${txId}/commit`);
    assert.equal(committed.response.status, 422);
    assert.equal(committed.data.kind, 'validation');
    assert.equal(committed.data.violations[0].constraint, 'fk_department_head');
    assert.equal(committed.data.committed.counts.employees, 7);
  });
});

test('HTTP API reports crash recovery and leaves real rows available', async () => {
  await withServer(async (base) => {
    const created = await postJson(base, '/api/tx');
    const txId = created.data.transaction.id;
    await postJson(base, `/api/tx/${txId}/deletions`, {
      table: 'departments',
      id: 'dep-loop',
    });

    const crashed = await postJson(base, `/api/tx/${txId}/commit`, {
      crashAfterDelete: 1,
    });
    assert.equal(crashed.response.status, 409);
    assert.equal(crashed.data.kind, 'crash');
    assert.equal(crashed.data.rolledBack, true);
    assert.equal(crashed.data.committed.counts.departments, 3);

    const state = await (await fetch(`${base}/api/state`)).json();
    assert.equal(state.committed.counts.departments, 3);
    assert.ok(state.committed.rows.departments.some((row) => row.id === 'dep-loop'));
  });
});
