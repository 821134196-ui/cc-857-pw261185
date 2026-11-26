const NODE_W = 220;
const NODE_H = 76;
const COL_GAP = 76;
const ROW_GAP = 28;
const PAD_X = 34;
const PAD_Y = 28;

const SCENARIOS = {
  'fk-failure': {
    deletes: [{ table: 'employees', id: 'emp-ice' }],
    hint: '图中 emp-ice、emp-bao、emp-chen 会进入删除集合；dep-alpine 是仍存在的延迟外键阻塞方。直接点击“提交并执行提交时校验”。',
  },
  'employee-cycle': {
    deletes: [{ table: 'employees', id: 'emp-o' }],
    hint: 'emp-o 与 emp-uro 互相担任经理。Map 会第二次看到 emp-o，但不会重复删除；紫色虚线是 SCC 识别出的循环边。',
  },
  'comment-cycle': {
    deletes: [{ table: 'comments', id: 'cmt-a' }],
    hint: 'cmt-a 与 cmt-b 互相回复，cmt-c 也是 cmt-a 的子评论。闭包应包含 cmt-a、cmt-b、cmt-c，且每条只删除一次。',
  },
  'department-success': {
    deletes: [{ table: 'departments', id: 'dep-alpine' }],
    hint: '部门、员工、项目、任务形成完整级联闭包；部门负责人也在闭包中，因此提交校验通过。',
  },
  'crash-loop': {
    deletes: [{ table: 'departments', id: 'dep-loop' }],
    crashAfterDelete: 2,
    hint: '已把崩溃点设为第 2 次唯一行删除。点击“删除中途崩溃并恢复”，已提交版本不会前进。',
  },
};

let serverState = null;
let retainedSnapshot = null;
let tx = null;
let report = null;
let statementError = null;
let busy = false;

const $ = (selector) => document.querySelector(selector);

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data?.error?.message || data?.message || `请求失败：${response.status}`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function parseNodeId(value) {
  const index = String(value).indexOf(':');
  return { table: value.slice(0, index), id: value.slice(index + 1) };
}

function planInView() {
  return tx?.plan ?? report?.plan ?? null;
}

function pendingIdSet(plan = tx?.plan) {
  return new Set((plan?.pendingNodes ?? []).map((node) => node.id));
}

function isCommittedReport(value) {
  return Boolean(value?.ok && value.kind !== 'rollback' && !value.rolledBack);
}

function isTransactionGoneError(error) {
  const code = error?.data?.error?.code;
  return code === 'TRANSACTION_NOT_FOUND' || code === 'TRANSACTION_CLOSED';
}

async function init() {
  try {
    const [health, stateData] = await Promise.all([
      api('/api/health'),
      api('/api/state'),
    ]);
    $('#healthPill').textContent = health.ok ? '服务正常' : '服务异常';
    serverState = stateData;
    retainedSnapshot = stateData.committed;
    await beginTransaction({ clearReport: true, renderNow: false });
    bindEvents();
    render();
    document.body.dataset.appReady = 'true';
    window.__LAB__ = {
      api,
      getState: () => ({ serverState, retainedSnapshot, tx, report, busy }),
      stageDelete,
      loadScenario,
      commitTransaction,
      rollbackTransaction,
    };
  } catch (error) {
    $('#healthPill').textContent = '初始化失败';
    $('#reportBody').innerHTML = `<div class="report-summary error"><div><strong>无法连接服务</strong>${escapeHtml(error.message)}</div></div>`;
  }
}

function bindEvents() {
  $('#resetBtn').addEventListener('click', resetDemo);
  $('#newTxBtn').addEventListener('click', async () => {
    report = null;
    statementError = null;
    await beginTransaction();
  });
  $('#commitBtn').addEventListener('click', () => commitTransaction(false));
  $('#crashBtn').addEventListener('click', () => commitTransaction(true));
  $('#rollbackBtn').addEventListener('click', rollbackTransaction);
  $('#refreshRetainedBtn').addEventListener('click', refreshState);

  document.querySelectorAll('[data-scenario]').forEach((button) => {
    button.addEventListener('click', () => loadScenario(button.dataset.scenario));
  });

  $('#tableBrowser').addEventListener('click', (event) => {
    const button = event.target.closest('.js-delete-row');
    if (!button || button.disabled) return;
    stageDelete(button.dataset.table, button.dataset.id);
  });

  $('#constraintModes').addEventListener('change', (event) => {
    const select = event.target.closest('select[data-constraint]');
    if (!select) return;
    changeConstraintMode(select.dataset.constraint, select.value);
  });
}

async function refreshState() {
  try {
    serverState = await api('/api/state');
    retainedSnapshot = serverState.committed;
    render();
  } catch (error) {
    statementError = error;
    render();
  }
}

async function beginTransaction(options = {}) {
  if (options.clearReport !== false) {
    report = null;
    statementError = null;
  }
  const data = await api('/api/tx', { method: 'POST' });
  tx = data.transaction;
  if (options.renderNow !== false) render();
  return tx;
}

async function resetDemo() {
  if (busy) return;
  busy = true;
  try {
    const data = await api('/api/reset', { method: 'POST' });
    serverState = data.state;
    retainedSnapshot = data.committed;
    report = null;
    statementError = null;
    tx = null;
    await beginTransaction();
  } catch (error) {
    statementError = error;
    render();
  } finally {
    busy = false;
    render();
  }
}

async function rollbackSilentlyIfNeeded() {
  if (tx?.id && tx.status === 'active') {
    try {
      await api(`/api/tx/${tx.id}/rollback`, { method: 'POST' });
    } catch {
      // 旧事务可能已经结束；场景载入以新事务为准。
    }
  }
  tx = null;
}

async function loadScenario(name) {
  if (busy) return;
  const scenario = SCENARIOS[name];
  if (!scenario) return;
  busy = true;
  report = null;
  statementError = null;
  $('#actionHint').textContent = scenario.hint;
  if (scenario.crashAfterDelete) $('#crashAfterInput').value = scenario.crashAfterDelete;

  try {
    // 一键场景始终恢复固定种子，保证成功提交后仍可重复演示同一场景。
    const resetData = await api('/api/reset', { method: 'POST' });
    serverState = resetData.state;
    retainedSnapshot = resetData.committed;
    tx = null;
    await beginTransaction({ renderNow: false });
    for (const deletion of scenario.deletes) {
      const data = await api(`/api/tx/${tx.id}/deletions`, {
        method: 'POST',
        body: deletion,
      });
      tx = data.transaction;
    }
  } catch (error) {
    statementError = error;
    if (error.data?.transaction) tx = error.data.transaction;
  } finally {
    busy = false;
    render();
  }
}

async function stageDelete(table, id) {
  if (busy) return;
  busy = true;
  statementError = null;
  try {
    if (!tx || tx.status !== 'active') {
      report = null;
      await beginTransaction({ renderNow: false });
    }
    const data = await api(`/api/tx/${tx.id}/deletions`, {
      method: 'POST',
      body: { table, id },
    });
    tx = data.transaction;
  } catch (error) {
    if (isTransactionGoneError(error)) {
      // 页面打开期间可能有外部 /api/reset 或服务重启清空了事务表。
      // 自愈为新事务并重试本次删除一次，避免 E2E 的第一次点击落在死事务上。
      tx = null;
      try {
        await beginTransaction({ renderNow: false });
        const retry = await api(`/api/tx/${tx.id}/deletions`, {
          method: 'POST',
          body: { table, id },
        });
        tx = retry.transaction;
        statementError = null;
      } catch (retryError) {
        statementError = retryError;
        tx = null;
      }
    } else {
      statementError = error;
      try {
        const fresh = await api(`/api/tx/${tx.id}`);
        tx = fresh.transaction;
      } catch {
        // 保留原事务视图；服务端会在提交时再次权威校验。
      }
    }
  } finally {
    busy = false;
    render();
  }
}

async function changeConstraintMode(constraint, mode) {
  if (busy || !tx) return;
  busy = true;
  statementError = null;
  try {
    const data = await api(`/api/tx/${tx.id}/constraints`, {
      method: 'POST',
      body: { constraint, mode },
    });
    tx = data.transaction;
  } catch (error) {
    if (isTransactionGoneError(error)) {
      tx = null;
      try {
        await beginTransaction({ renderNow: false });
        const retry = await api(`/api/tx/${tx.id}/constraints`, {
          method: 'POST',
          body: { constraint, mode },
        });
        tx = retry.transaction;
        statementError = null;
      } catch (retryError) {
        statementError = retryError;
        tx = null;
      }
    } else {
      statementError = error;
      try {
        const fresh = await api(`/api/tx/${tx.id}`);
        tx = fresh.transaction;
      } catch {
        // 模式修改失败时服务端已回滚该设置。
      }
    }
  } finally {
    busy = false;
    render();
  }
}

async function commitTransaction(crash) {
  if (busy) return;
  busy = true;
  statementError = null;
  try {
    if (!tx || tx.status !== 'active') await beginTransaction({ renderNow: false });
    const crashAfterDelete = Number($('#crashAfterInput').value || 1);
    const data = await api(`/api/tx/${tx.id}/commit`, {
      method: 'POST',
      body: crash ? { crashAfterDelete } : {},
    });
    report = data;
    retainedSnapshot = data.committed;
    tx = null;
    serverState = await api('/api/state');
  } catch (error) {
    const body = error.data;
    if (body && (body.kind === 'validation' || body.kind === 'crash')) {
      report = body;
      retainedSnapshot = body.committed;
      tx = null;
      try {
        serverState = await api('/api/state');
      } catch {
        // 保留提交响应中的权威快照。
      }
    } else {
      statementError = error;
      if (isTransactionGoneError(error)) {
        tx = null;
      } else {
        try {
          const fresh = await api(`/api/tx/${tx.id}`);
          tx = fresh.transaction;
        } catch {
          // 非预期错误下保持当前界面，便于诊断。
        }
      }
    }
  } finally {
    busy = false;
    render();
  }
}

async function rollbackTransaction() {
  if (busy) return;
  if (!tx?.id) {
    report = { kind: 'info', message: '当前没有活动事务。' };
    render();
    return;
  }
  busy = true;
  try {
    const data = await api(`/api/tx/${tx.id}/rollback`, { method: 'POST' });
    report = { kind: 'rollback', ...data };
    retainedSnapshot = data.committed;
    tx = null;
  } catch (error) {
    statementError = error;
  } finally {
    busy = false;
    render();
  }
}

function render() {
  if (!serverState || !retainedSnapshot) return;
  $('#versionPill').textContent = `已提交版本：v${retainedSnapshot.version} · ${retainedSnapshot.totalRows} 行`;
  renderTables();
  renderTransactionPanel();
  renderGraphSection();
  renderReport();
  renderRetained();
  document.querySelectorAll('button').forEach((button) => {
    if (button.id === 'resetBtn' || button.id === 'newTxBtn') button.disabled = busy;
  });
  $('#commitBtn').disabled = busy || !tx;
  const pendingCount = tx?.plan?.counts.pendingNodes ?? 0;
  $('#crashBtn').disabled = busy || !tx || pendingCount === 0;
  $('#crashBtn').title = pendingCount === 0 ? '请先加入至少一条待删除记录' : '';
  $('#rollbackBtn').disabled = busy || !tx;
}

function renderTables() {
  const pending = pendingIdSet();
  const reportPlan = report?.plan;
  const failureRetained = report && !report.ok && report.committed ? new Set(reportPlan?.pendingNodes?.map((n) => n.id) ?? []) : null;

  $('#tableBrowser').innerHTML = serverState.tableOrder.map((tableName) => {
    const table = serverState.schema[tableName];
    const rows = retainedSnapshot.rows[tableName] ?? [];
    return `
      <article class="table-card" data-testid="table-${escapeHtml(tableName)}">
        <div class="table-card-head">
          <strong>${escapeHtml(table.label)} <code>${escapeHtml(tableName)}</code></strong>
          <span>${rows.length} 行</span>
        </div>
        <div class="record-list">
          ${rows.length === 0 ? '<div class="muted" style="padding:10px">本表当前没有真实记录。</div>' : rows.map((row) => {
            const node = `${tableName}:${row.id}`;
            const isPending = pending.has(node);
            const isRetainedFailure = failureRetained?.has(node);
            return `
              <div class="record-row ${isPending ? 'pending' : ''} ${isRetainedFailure ? 'retained-flash' : ''}" data-node="${escapeHtml(node)}">
                <div class="record-main">
                  <div class="record-title">${escapeHtml(row.name || row.title || row.body || row.id)}</div>
                  <div class="record-meta">${escapeHtml(JSON.stringify(row))}</div>
                </div>
                <div class="row-actions">
                  ${isPending ? '<span class="badge delete">待删除</span>' : ''}
                  ${isRetainedFailure && !isPending ? '<span class="retained-tag">✓ 失败后保留</span>' : ''}
                  <button
                    class="mini-btn js-delete-row"
                    data-table="${escapeHtml(tableName)}"
                    data-id="${escapeHtml(row.id)}"
                    ${isPending ? 'disabled' : ''}
                    type="button"
                    data-testid="delete-${escapeHtml(node)}"
                  >加入删除</button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </article>
    `;
  }).join('');
}

function renderTransactionPanel() {
  const plan = planInView();
  if (!tx) {
    $('#txSummary').innerHTML = isCommittedReport(report)
      ? `上一笔事务已原子提交，真实快照已前进到 <strong>v${report.version}</strong>。可开始新事务继续操作。`
      : '当前没有活动事务。可从左侧选择记录，系统会自动开启新事务。';
  } else {
    $('#txSummary').innerHTML = `事务 <code>${escapeHtml(tx.id.slice(0, 18))}…</code> 活动中 · 快照基线 <strong>v${tx.baseVersion}</strong> · ${plan?.counts.pendingNodes ?? 0} 条唯一待删除记录`;
  }

  const stats = plan?.counts;
  $('#graphStats').innerHTML = stats ? `
    <span class="stat-chip danger" data-testid="stat-pending">待删 ${stats.pendingNodes}</span>
    <span class="stat-chip cycle">循环 ${stats.cycles}</span>
    <span class="stat-chip cycle">避免重复 ${stats.duplicateHits}</span>
    <span class="stat-chip warn">阻塞 ${stats.blockers}</span>
    <span class="stat-chip">置空 ${stats.effects}</span>
  ` : '';

  const modes = tx?.constraintModes ?? {};
  $('#constraintModes').innerHTML = Object.entries(serverState.schema).flatMap(([tableName, table]) =>
    table.foreignKeys.map((fk) => {
      const mode = modes[fk.name] ?? fk.initially;
      return `
        <label class="constraint-row" data-testid="constraint-${escapeHtml(fk.name)}">
          <span>
            <span class="constraint-name">${escapeHtml(fk.name)}</span>
            <span class="constraint-sql">${escapeHtml(fk.deferrable ? `DEFERRABLE INITIALLY ${fk.initially}` : 'NOT DEFERRABLE')} · ON DELETE ${escapeHtml(fk.onDelete)}</span>
            <span class="constraint-desc">${escapeHtml(fk.description || '')}</span>
          </span>
          <select data-constraint="${escapeHtml(fk.name)}" ${!tx || !fk.deferrable ? 'disabled' : ''} aria-label="约束 ${escapeHtml(fk.name)} 的检查时机">
            <option value="DEFERRED" ${mode === 'DEFERRED' ? 'selected' : ''}>延迟/提交</option>
            <option value="IMMEDIATE" ${mode === 'IMMEDIATE' ? 'selected' : ''}>立即</option>
          </select>
        </label>
      `;
    }),
  ).join('');
}

function renderGraphSection() {
  const plan = planInView();
  const canvas = $('#graphCanvas');
  if (!plan || plan.nodes.length === 0) {
    canvas.innerHTML = `
      <div class="empty-graph">
        <strong>待删除图为空</strong>
        <span>点击左侧记录的“加入删除”，或选择上方练习场景。</span>
      </div>`;
    $('#deleteSequence').innerHTML = '';
    $('#duplicateEvents').innerHTML = '<div class="muted">尚无事务操作。</div>';
    return;
  }

  canvas.innerHTML = '<div class="graph-inner" id="graphInner"></div>';
  const inner = $('#graphInner');
  const positions = layoutGraph(plan, canvas);
  const maxX = Math.max(...[...positions.values()].map((p) => p.x + NODE_W));
  const maxY = Math.max(...[...positions.values()].map((p) => p.y + NODE_H));
  const width = Math.max(maxX + PAD_X, canvas.clientWidth - 2);
  const height = Math.max(maxY + PAD_Y, 500);
  inner.style.width = `${width}px`;
  inner.style.height = `${height}px`;

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'graph-svg');
  svg.setAttribute('width', width);
  svg.setAttribute('height', height);
  svg.innerHTML = `
    <defs>
      ${['cascade', 'block', 'nullify', 'covered', 'cycle'].map((kind) => {
        const color = { cascade: '#c92a2a', block: '#b25e09', nullify: '#176a8c', covered: '#98a2b3', cycle: '#7b3ff2' }[kind];
        return `<marker id="arrow-${kind}" markerWidth="10" markerHeight="10" refX="8" refY="3" orient="auto" markerUnits="strokeWidth">
          <path d="M0,0 L8,3 L0,6 Z" fill="${color}"></path>
        </marker>`;
      }).join('')}
    </defs>
  `;

  for (const edge of plan.edges) {
    const from = positions.get(edge.from);
    const to = positions.get(edge.to);
    if (!from || !to) continue;
    const kindClass = edge.inCycle ? 'cycle' : edge.kind;
    const points = edgeEndpoints(from, to, edge.inCycle);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('class', `edge-path ${kindClass}`);
    path.setAttribute('d', points.d);
    path.setAttribute('marker-end', `url(#arrow-${kindClass})`);
    const title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
    title.textContent = `${edge.fkName}: ${edge.from} -> ${edge.to} (${edge.action})`;
    path.appendChild(title);
    svg.appendChild(path);

    const labelWidth = edge.label.length * 11 + 14;
    const labelGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    labelGroup.setAttribute('transform', `translate(${points.labelX},${points.labelY})`);
    labelGroup.innerHTML = `
      <rect class="edge-label-bg" x="${-labelWidth / 2}" y="-11" width="${labelWidth}" height="21" rx="7"></rect>
      <text class="edge-label-text" text-anchor="middle" y="4">${escapeHtml(edge.label)}</text>
    `;
    svg.appendChild(labelGroup);
  }

  inner.appendChild(svg);

  for (const node of plan.nodes) {
    const pos = positions.get(node.id);
    const element = document.createElement('div');
    element.className = `graph-node ${node.operation}`;
    element.dataset.testid = `graph-node-${node.id}`;
    element.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
    const opLabel = node.operation === 'DELETE' ? '删除' : node.operation === 'BLOCKED' ? '阻塞' : '置空';
    element.innerHTML = `
      <div class="node-top">
        <span class="node-table">${escapeHtml(node.tableLabel)} · ${escapeHtml(node.table)}</span>
        <span class="node-op ${node.operation}">${opLabel}</span>
      </div>
      <div class="node-label">${escapeHtml(node.label)}</div>
      <div class="node-id">${escapeHtml(node.id)}</div>
    `;
    inner.appendChild(element);
  }

  $('#deleteSequence').innerHTML = plan.physicalOrder.map((nodeId) => {
    const node = plan.nodes.find((item) => item.id === nodeId);
    const { table, id } = parseNodeId(nodeId);
    return `<li data-testid="sequence-item">${escapeHtml(table)} ${escapeHtml(id)} — ${escapeHtml(node?.label ?? '')}</li>`;
  }).join('');

  const events = [
    ...(plan.duplicateEvents ?? []),
    ...(plan.cycles ?? []).map((cycle) => ({
      message: `SCC 循环分量：${cycle.nodes.join(' → ')}。提交校验按最终完整快照执行，物理执行仍保持每节点一次。`,
    })),
  ];
  $('#duplicateEvents').innerHTML = events.length
    ? events.map((event) => `<div class="duplicate-item">${escapeHtml(event.message)}</div>`).join('')
    : '<div class="muted">没有重复访问或循环；闭包中的每个节点都由 Map 唯一约束。</div>';
}

function layoutGraph(plan, canvas) {
  const columns = new Map();
  let maxDepth = 0;
  for (const node of plan.nodes) {
    if (Number.isInteger(node.depth)) {
      columns.set(node.id, node.depth);
      maxDepth = Math.max(maxDepth, node.depth);
    }
  }
  for (const node of plan.nodes) {
    if (!columns.has(node.id)) columns.set(node.id, maxDepth + 1);
  }

  // 根据边为 SET NULL / BLOCKED 外部节点补充列位置。
  for (let pass = 0; pass < plan.nodes.length + 2; pass += 1) {
    for (const edge of plan.edges) {
      const fromCol = columns.get(edge.from);
      const toCol = columns.get(edge.to);
      if (fromCol === undefined) continue;
      if (toCol === undefined || toCol <= fromCol) {
        const targetNode = plan.nodes.find((n) => n.id === edge.to);
        if (targetNode && targetNode.depth === null) {
          columns.set(edge.to, fromCol + 1);
        }
      }
    }
  }

  const byColumn = new Map();
  for (const [id, column] of columns) {
    if (!byColumn.has(column)) byColumn.set(column, []);
    byColumn.get(column).push(id);
  }
  for (const ids of byColumn.values()) ids.sort();

  const positions = new Map();
  for (const [column, ids] of byColumn) {
    ids.forEach((id, rowIndex) => {
      positions.set(id, {
        x: PAD_X + column * (NODE_W + COL_GAP),
        y: PAD_Y + rowIndex * (NODE_H + ROW_GAP),
      });
    });
  }
  return positions;
}

function edgeEndpoints(from, to, isCycle) {
  const fx = from.x + NODE_W / 2;
  const fy = from.y + NODE_H / 2;
  const tx = to.x + NODE_W / 2;
  const ty = to.y + NODE_H / 2;
  const dx = tx - fx;
  const dy = ty - fy;

  if (Math.abs(dx) >= Math.abs(dy) * 0.85) {
    let x1; let y1 = fy; let x2; let y2 = ty;
    if (dx >= 0) {
      x1 = from.x + NODE_W;
      x2 = to.x;
    } else {
      x1 = from.x;
      x2 = to.x + NODE_W;
    }
    const curvature = Math.max(42, Math.abs(x2 - x1) * 0.42);
    const direction = dx >= 0 ? 1 : -1;
    return {
      d: `M ${x1} ${y1} C ${x1 + curvature * direction} ${y1}, ${x2 - curvature * direction} ${y2}, ${x2} ${y2}`,
      labelX: (x1 + x2) / 2,
      labelY: (y1 + y2) / 2 - 8,
    };
  }

  let x1 = fx; let y1; let x2 = tx; let y2;
  let lateral = 0;
  if (dy >= 0) {
    y1 = from.y + NODE_H;
    y2 = to.y;
    if (isCycle && Math.abs(dx) < 12) lateral = 82;
  } else {
    y1 = from.y;
    y2 = to.y + NODE_H;
    if (isCycle && Math.abs(dx) < 12) lateral = -82;
  }
  const curvature = Math.max(34, Math.abs(y2 - y1) * 0.75);
  const verticalDirection = dy >= 0 ? 1 : -1;
  return {
    d: `M ${x1} ${y1} C ${x1 + lateral} ${y1 + curvature * verticalDirection}, ${x2 + lateral} ${y2 - curvature * verticalDirection}, ${x2} ${y2}`,
    labelX: (x1 + x2) / 2 + lateral * 0.55,
    labelY: (y1 + y2) / 2,
  };
}

function renderReport() {
  const body = $('#reportBody');
  const errorViolations = statementError?.data?.error?.violations ?? statementError?.violations;
  if (statementError) {
    body.innerHTML = `
      <div class="report-summary error">
        <div>
          <strong>语句/约束操作被拒绝，当前事务未按该请求推进</strong>
          ${escapeHtml(statementError.message)}
        </div>
      </div>
      ${renderViolations(errorViolations ?? [])}
      <div class="muted">立即约束必须在语句结束时成立；可把对应可延迟约束切换为“延迟/提交”，或调整删除图。</div>
    `;
    return;
  }

  if (!report) {
    body.innerHTML = '<div class="muted">等待操作。提交失败或崩溃后，这里会显示完整原因和恢复结果。</div>';
    return;
  }

  if (report.kind === 'validation') {
    body.innerHTML = `
      <div class="report-summary error" data-testid="validation-failed">
        <div>
          <strong>提交时校验失败 · 整笔事务已撤回</strong>
          ${escapeHtml(report.message)}
        </div>
      </div>
      ${renderViolations(report.violations ?? [])}
      <dl class="kv-grid">
        <dt>检查位置</dt><dd>COMMIT（最终完整快照）</dd>
        <dt>执行外键检查</dt><dd>${report.validation?.evaluations ?? 0} 行次</dd>
        <dt>违规数量</dt><dd>${report.violations?.length ?? 0}</dd>
        <dt>已提交版本</dt><dd>v${report.committed?.version}</dd>
      </dl>
    `;
    return;
  }

  if (report.kind === 'crash') {
    body.innerHTML = `
      <div class="report-summary crash" data-testid="crash-recovered">
        <div>
          <strong>删除中途崩溃 · 已自动恢复并整笔撤回</strong>
          ${escapeHtml(report.message)}
        </div>
      </div>
      <div><strong>${escapeHtml(report.crash?.message ?? '')}</strong></div>
      <ol class="event-list">
        ${(report.crash?.partialEvents ?? []).map((event) => `<li>${escapeHtml(event.message)}</li>`).join('')}
      </ol>
      <dl class="kv-grid">
        <dt>丢弃草稿写入</dt><dd>${report.recovery?.discardedShadowWrites ?? 0} 次</dd>
        <dt>恢复策略</dt><dd>${escapeHtml(report.recovery?.strategy ?? '')}</dd>
        <dt>未变版本</dt><dd>v${report.recovery?.committedVersionUnchanged ?? report.committed?.version}</dd>
      </dl>
    `;
    return;
  }

  if (report.kind === 'info') {
    body.innerHTML = `
      <div class="report-summary info">
        <div><strong>提示</strong>${escapeHtml(report.message ?? '')}</div>
      </div>`;
    return;
  }

  if (report.kind === 'rollback' || report.rolledBack) {
    body.innerHTML = `
      <div class="report-summary info" data-testid="rollback-success">
        <div><strong>事务已回滚 · 整笔撤回</strong>${escapeHtml(report.message ?? '待删除图已丢弃，真实记录未改变。')}</div>
      </div>
    `;
    return;
  }

  body.innerHTML = `
    <div class="report-summary success" data-testid="commit-success">
      <div>
        <strong>${report.noop ? `空提交 · 已提交版本仍为 v${report.version}` : `提交成功 · 新版本 v${report.version}`}</strong>
        ${escapeHtml(report.message)}
      </div>
    </div>
    <div class="muted">提交前完成 ${report.validation?.evaluations ?? 0} 行次外键检查，0 个违规。</div>
    <ol class="event-list">
      ${(report.events ?? []).map((event) => `<li>${escapeHtml(event.message)}</li>`).join('')}
    </ol>
  `;
}

function renderViolations(violations) {
  if (!violations.length) return '';
  return `<div class="violation-list" data-testid="violation-list">
    ${violations.map((violation) => `
      <div class="violation" data-testid="violation-item">
        <strong>${escapeHtml(violation.constraint)}</strong>（${escapeHtml(violation.timing ?? 'COMMIT')}）<br />
        ${escapeHtml(violation.message)}
      </div>
    `).join('')}
  </div>`;
}

function renderRetained() {
  if (!retainedSnapshot) return;
  const plan = planInView();
  const pendingNodes = plan?.pendingNodes ?? [];
  const failed = report && !report.ok;
  const succeeded = isCommittedReport(report);

  let bannerClass = 'none';
  let bannerHtml = '当前显示实时已提交快照。点击“重新读取”可绕过事务视图，直接读取真实存储。';
  if (failed) {
    bannerClass = 'ok';
    bannerHtml = `✓ 操作失败后已重新读取真实存储：版本仍为 <strong>v${retainedSnapshot.version}</strong>，共 <strong>${retainedSnapshot.totalRows}</strong> 行；下列待删除记录均已核对为保留。`;
  } else if (succeeded) {
    bannerClass = 'none';
    bannerHtml = report.noop
      ? `空提交没有产生写入，真实存储版本仍为 <strong>v${retainedSnapshot.version}</strong>。`
      : `提交已原子发布到 <strong>v${retainedSnapshot.version}</strong>；下列原待删除节点应显示“已不存在”。`;
  }

  const checks = pendingNodes.map((node) => {
    const { table, id } = parseNodeId(node.id);
    const exists = (retainedSnapshot.rows[table] ?? []).some((row) => String(row.id) === id);
    return `
      <div class="retained-check ${exists ? '' : 'absent'}" data-testid="retained-check">
        <span>${escapeHtml(node.tableLabel)} · <code>${escapeHtml(node.id)}</code> — ${escapeHtml(node.label)}</span>
        <strong>${exists ? '✓ 真实保留' : '× 已删除'}</strong>
      </div>
    `;
  }).join('');

  $('#retainedBody').innerHTML = `
    <div class="retained-banner ${bannerClass}" data-testid="retained-banner">${bannerHtml}</div>
    <div class="count-grid">
      ${serverState.tableOrder.map((table) => `
        <div class="count-tile">
          <strong data-testid="count-${escapeHtml(table)}">${retainedSnapshot.counts[table] ?? 0}</strong>
          <span>${escapeHtml(serverState.schema[table].label)}</span>
        </div>
      `).join('')}
    </div>
    ${checks ? `<div class="retained-checks">${checks}</div>` : ''}
    <details open>
      <summary class="muted" style="cursor:pointer;font-weight:800;margin-bottom:6px">查看真实存储 JSON</summary>
      <pre class="retained-json" data-testid="retained-json">${escapeHtml(JSON.stringify(retainedSnapshot.rows, null, 2))}</pre>
    </details>
  `;
}

init();
