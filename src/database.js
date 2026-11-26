import { randomUUID } from 'node:crypto';
import {
  SCHEMA,
  TABLE_ORDER,
  createSeedRows,
  SCHEMA_VERSION,
} from './schema.js';
import {
  ConstraintViolationError,
  SimulatedCrashError,
} from './errors.js';

export const nodeId = (table, id) => `${table}:${String(id)}`;

export function parseNodeId(value) {
  const separator = String(value).indexOf(':');
  if (separator < 0) return { table: value, id: undefined };
  return {
    table: value.slice(0, separator),
    id: value.slice(separator + 1),
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Tarjan SCC：用于在界面上准确标出环形边。
 * 环形只影响展示，防重复删除由 pending Map 保证。
 */
function detectCycles(edges) {
  const nodeIds = new Set(edges.flatMap((edge) => [edge.from, edge.to]));
  const adjacency = new Map([...nodeIds].map((id) => [id, []]));
  for (const edge of edges) adjacency.get(edge.from)?.push(edge);

  let nextIndex = 0;
  const indices = new Map();
  const lowLinks = new Map();
  const stack = [];
  const onStack = new Set();
  const components = [];

  function visit(nodeId) {
    indices.set(nodeId, nextIndex);
    lowLinks.set(nodeId, nextIndex);
    nextIndex += 1;
    stack.push(nodeId);
    onStack.add(nodeId);

    for (const edge of adjacency.get(nodeId) ?? []) {
      const neighbor = edge.to;
      if (!indices.has(neighbor)) {
        visit(neighbor);
        lowLinks.set(nodeId, Math.min(lowLinks.get(nodeId), lowLinks.get(neighbor)));
      } else if (onStack.has(neighbor)) {
        lowLinks.set(nodeId, Math.min(lowLinks.get(nodeId), indices.get(neighbor)));
      }
    }

    if (lowLinks.get(nodeId) === indices.get(nodeId)) {
      const component = [];
      let current;
      do {
        current = stack.pop();
        onStack.delete(current);
        component.push(current);
      } while (current !== nodeId);
      components.push(component);
    }
  }

  for (const nodeId of nodeIds) {
    if (!indices.has(nodeId)) visit(nodeId);
  }

  const cycles = [];
  for (const component of components) {
    const memberSet = new Set(component);
    const internalEdges = edges.filter(
      (edge) => memberSet.has(edge.from) && memberSet.has(edge.to),
    );
    const hasSelfLoop = internalEdges.some((edge) => edge.from === edge.to);
    if (component.length > 1 || hasSelfLoop) {
      for (const edge of internalEdges) edge.inCycle = true;
      cycles.push({
        nodes: component,
        edgeKeys: internalEdges.map((edge) => edge.key),
      });
    }
  }
  return cycles;
}

/**
 * 一个带快照和事务表的受限关系数据库。
 *
 * 已提交状态只在整笔提交的最后通过 installCommittedSnapshot 一次性切换；
 * 删除过程中修改的都是事务私有草稿。因此即使删除函数中途抛出
 * SimulatedCrashError，外部看到的已提交记录也从未被部分修改。
 */
export class RelationalDatabase {
  constructor(options = {}) {
    this.schema = options.schema ?? SCHEMA;
    this.tableOrder = options.tableOrder ?? TABLE_ORDER;
    this.seedFactory = options.seedFactory ?? createSeedRows;
    this.schemaVersion = SCHEMA_VERSION;
    this.reset({ silent: true });
  }

  reset(options = {}) {
    this.committed = this.seedFactory();
    this.version = 1;
    this.transactions = new Map();
    this.audit = [
      {
        at: new Date().toISOString(),
        type: 'RESET',
        version: this.version,
        message: '已恢复内置练习数据。',
      },
    ];
    if (!options.silent) return this.committedSnapshot();
  }

  begin() {
    const id = `tx_${randomUUID()}`;
    const tx = new Transaction(this, id);
    this.transactions.set(id, tx);
    this.audit.push({ at: new Date().toISOString(), type: 'BEGIN', txId: id });
    return tx.view();
  }

  getTransaction(id) {
    return this.transactions.get(id);
  }

  requireTransaction(id) {
    const tx = this.transactions.get(id);
    if (!tx) {
      const error = new Error(`事务不存在或已结束：${id}`);
      error.code = 'TRANSACTION_NOT_FOUND';
      error.status = 404;
      throw error;
    }
    if (tx.status !== 'active') {
      const error = new Error(`事务已结束：${id}（${tx.status}）`);
      error.code = 'TRANSACTION_CLOSED';
      error.status = 409;
      throw error;
    }
    return tx;
  }

  requestDelete(txId, input) {
    const tx = this.requireTransaction(txId);
    return tx.requestDelete(input);
  }

  setConstraintMode(txId, input) {
    const tx = this.requireTransaction(txId);
    return tx.setConstraintMode(input);
  }

  rollback(txId) {
    const tx = this.transactions.get(txId);
    if (!tx) return { ok: true, rolledBack: true, alreadyFinished: true, committed: this.committedSnapshot() };
    tx.status = 'rolled_back';
    this.transactions.delete(txId);
    this.audit.push({ at: new Date().toISOString(), type: 'ROLLBACK', txId });
    return {
      ok: true,
      rolledBack: true,
      txId,
      message: '事务已撤回，待删除图被丢弃；已提交记录未改变。',
      committed: this.committedSnapshot(),
    };
  }

  /**
   * 高层提交入口：把“校验失败”和“模拟崩溃”都转换为结构化结果，
   * 并确保事务被清理、已提交快照保持不变。
   */
  commit(txId, options = {}) {
    const tx = this.transactions.get(txId);
    if (!tx) {
      const error = new Error(`事务不存在或已结束：${txId}`);
      error.code = 'TRANSACTION_NOT_FOUND';
      error.status = 404;
      throw error;
    }

    try {
      const result = tx.commit(options);
      this.transactions.delete(txId);
      this.audit.push({
        at: new Date().toISOString(),
        type: 'COMMIT',
        txId,
        version: result.version,
        deleted: result.plan.counts.pendingNodes,
      });
      return result;
    } catch (error) {
      this.transactions.delete(txId);

      if (error instanceof ConstraintViolationError) {
        tx.status = 'commit_failed_rolled_back';
        this.audit.push({
          at: new Date().toISOString(),
          type: 'COMMIT_REJECTED',
          txId,
          violations: error.violations.length,
        });
        return {
          ok: false,
          kind: 'validation',
          txId,
          rolledBack: true,
          message: '提交时外键校验失败，整笔事务已撤回；下列真实记录均保留。',
          violations: error.violations,
          validation: error.report,
          plan: tx.lastPlan,
          committed: this.committedSnapshot(),
        };
      }

      if (error instanceof SimulatedCrashError) {
        tx.status = 'crashed_recovered';
        this.audit.push({
          at: new Date().toISOString(),
          type: 'CRASH_RECOVERED',
          txId,
          afterDelete: options.crashAfterDelete,
        });
        return {
          ok: false,
          kind: 'crash',
          txId,
          crashed: true,
          rolledBack: true,
          message: '删除中途发生模拟崩溃。恢复程序丢弃了事务草稿，已提交数据整笔保留。',
          crash: {
            code: error.code,
            message: error.message,
            partialEvents: error.partialEvents,
          },
          plan: tx.lastPlan,
          recovery: {
            discardedShadowWrites: error.partialEvents.length,
            committedVersionUnchanged: this.version,
            strategy: '事务私有草稿 + 提交点原子切换；崩溃后丢弃未发布快照。',
          },
          committed: this.committedSnapshot(),
        };
      }

      tx.status = 'error_rolled_back';
      this.transactions.delete(txId);
      throw error;
    }
  }

  installCommittedSnapshot(tx, draft, plan, validation, events) {
    this.committed = draft;
    this.version += 1;
    return {
      ok: true,
      kind: 'committed',
      txId: tx.id,
      version: this.version,
      message: '提交成功：延迟外键校验通过，删除已原子发布。',
      plan,
      validation,
      events,
      committed: this.committedSnapshot(),
    };
  }

  committedSnapshot() {
    const rows = structuredClone(this.committed);
    const counts = Object.fromEntries(
      this.tableOrder.map((table) => [table, rows[table]?.length ?? 0]),
    );
    return {
      schemaVersion: this.schemaVersion,
      version: this.version,
      rows,
      counts,
      totalRows: Object.values(counts).reduce((sum, count) => sum + count, 0),
    };
  }

  state() {
    return {
      schemaVersion: this.schemaVersion,
      version: this.version,
      tableOrder: this.tableOrder,
      schema: this.schema,
      committed: this.committedSnapshot(),
      activeTransactions: [...this.transactions.keys()],
      audit: this.audit.slice(-20).reverse(),
    };
  }
}

class Transaction {
  constructor(db, id) {
    this.db = db;
    this.id = id;
    this.baseVersion = db.version;
    // 事务开始时复制已提交快照。练习系统不做并发合并，采用快照隔离。
    this.baseRows = structuredClone(db.committed);
    this.roots = [];
    this.status = 'active';
    this.lastPlan = null;
    this.constraintModes = Object.fromEntries(
      Object.values(db.schema).flatMap((table) =>
        table.foreignKeys.map((fk) => [fk.name, fk.initially]),
      ),
    );
  }

  requestDelete(input) {
    const table = input?.table;
    const id = input?.id;
    if (!table || id === undefined || id === null) {
      const error = new Error('删除请求必须包含 table 和 id');
      error.code = 'BAD_REQUEST';
      error.status = 400;
      throw error;
    }
    if (!this.db.schema[table]) {
      const error = new Error(`未知表：${table}`);
      error.code = 'UNKNOWN_TABLE';
      error.status = 400;
      throw error;
    }
    this.requireRow(table, id);

    const root = nodeId(table, id);
    const candidateRoots = this.roots.includes(root)
      ? [...this.roots]
      : [...this.roots, root];
    const candidatePlan = this.buildPlan(candidateRoots);

    // 非延迟（IMMEDIATE）约束必须在这条删除语句结束时成立。
    // 若不成立，拒绝整条语句，不把新 root 加入当前事务。
    const draft = this.materialize(candidatePlan, this.baseRows);
    const immediate = this.validateRows(draft, { currentModes: ['IMMEDIATE'] });
    if (immediate.violations.length > 0) {
      throw new ConstraintViolationError(
        immediate.violations,
        immediate,
      );
    }

    this.roots = candidateRoots;
    this.lastPlan = candidatePlan;
    return this.view();
  }

  setConstraintMode(input = {}) {
    const { constraint = 'ALL', mode } = input;
    if (!['DEFERRED', 'IMMEDIATE'].includes(mode)) {
      const error = new Error("mode 必须是 DEFERRED 或 IMMEDIATE");
      error.code = 'BAD_REQUEST';
      error.status = 400;
      throw error;
    }

    const allFks = this.allForeignKeys();
    if (constraint !== 'ALL') {
      const target = allFks.find(([name]) => name === constraint);
      if (!target) {
        const error = new Error(`未知约束：${constraint}`);
        error.code = 'UNKNOWN_CONSTRAINT';
        error.status = 400;
        throw error;
      }
      if (mode === 'DEFERRED' && !target[1].deferrable) {
        const error = new Error(`约束 ${constraint} 不是 DEFERRABLE，不能设为延迟检查`);
        error.code = 'CONSTRAINT_NOT_DEFERRABLE';
        error.status = 400;
        throw error;
      }
    }

    const previous = { ...this.constraintModes };
    for (const [name, fk] of allFks) {
      if (constraint !== 'ALL' && name !== constraint) continue;
      if (constraint === 'ALL' && !fk.deferrable) continue;
      this.constraintModes[name] = mode;
    }

    const plan = this.buildPlan(this.roots);
    const draft = this.materialize(plan, this.baseRows);
    const report = this.validateRows(draft, { currentModes: ['IMMEDIATE'] });
    if (report.violations.length > 0) {
      this.constraintModes = previous;
      throw new ConstraintViolationError(report.violations, report);
    }

    this.lastPlan = plan;
    return this.view();
  }

  allForeignKeys() {
    return Object.entries(this.db.schema).flatMap(([tableName, table]) =>
      table.foreignKeys.map((fk) => [fk.name, { ...fk, sourceTable: tableName }]),
    );
  }

  requireRow(table, id) {
    const row = this.findRow(this.baseRows, table, id);
    if (!row) {
      const error = new Error(`在事务快照中找不到 ${table} 记录 ${id}`);
      error.code = 'ROW_NOT_FOUND';
      error.status = 404;
      throw error;
    }
    return row;
  }

  findRow(rows, table, id) {
    return rows[table]?.find((row) => String(row.id) === String(id)) ?? null;
  }

  displayLabel(table, row) {
    if (!row) return String(row?.id ?? '?');
    return row.name || row.title || row.body || row.id;
  }

  incomingReferences(referencedTable) {
    const result = [];
    for (const [sourceTable, table] of Object.entries(this.db.schema)) {
      for (const fk of table.foreignKeys) {
        if (fk.referencedTable === referencedTable) {
          result.push({ sourceTable, fk });
        }
      }
    }
    return result;
  }

  findMatchingRows(rows, sourceTable, fk, targetRow) {
    const targetValues = fk.referencedColumns.map((column) => targetRow[column]);
    return rows[sourceTable].filter((sourceRow) => {
      const sourceValues = fk.columns.map((column) => sourceRow[column]);
      if (sourceValues.some((value) => value === null || value === undefined)) {
        return false;
      }
      return sourceValues.every((value, index) => value === targetValues[index]);
    });
  }

  /**
   * 计算删除闭包和界面图模型。
   * pending 是 Set/Map，循环引用再次命中同一节点时只记录 duplicateHit，
   * 绝不会第二次加入删除队列。
   */
  buildPlan(rootInputs = this.roots) {
    const roots = rootInputs.map((value) =>
      typeof value === 'string' ? value : nodeId(value.table, value.id),
    );

    for (const root of roots) {
      const { table, id } = parseNodeId(root);
      this.requireRow(table, id);
    }

    /** @type {Map<string, any>} */
    const pending = new Map();
    const queue = [];
    const edges = new Map();
    let duplicateHits = 0;
    const duplicateEvents = [];

    for (const root of roots) {
      if (!pending.has(root)) {
        const { table, id } = parseNodeId(root);
        const row = this.findRow(this.baseRows, table, id);
        pending.set(root, {
          id: root,
          table,
          rowId: String(id),
          row,
          depth: 0,
          operation: 'DELETE',
          discoveredFrom: null,
        });
        queue.push(root);
      }
    }

    const addEdge = (edge) => {
      if (!edges.has(edge.key)) edges.set(edge.key, edge);
      return edges.get(edge.key);
    };

    // 第一阶段：只沿 ON DELETE CASCADE 求闭包。
    while (queue.length > 0) {
      const currentId = queue.shift();
      const current = pending.get(currentId);

      for (const ref of this.incomingReferences(current.table)) {
        const { sourceTable, fk } = ref;
        if (fk.onDelete !== 'CASCADE') continue;

        const matching = this.findMatchingRows(
          this.baseRows,
          sourceTable,
          fk,
          current.row,
        );

        for (const sourceRow of matching) {
          const sourceId = nodeId(sourceTable, sourceRow.id);
          const key = `${fk.name}|${currentId}->${sourceId}`;
          const alreadyPending = pending.has(sourceId);
          const backEdge = alreadyPending && this.isAncestor(pending, currentId, sourceId);

          addEdge({
            key,
            from: currentId,
            to: sourceId,
            fkName: fk.name,
            action: fk.onDelete,
            kind: 'cascade',
            label: backEdge ? '循环回边·已访问' : fk.onDelete,
            duplicate: alreadyPending,
            backEdge,
          });

          if (alreadyPending) {
            duplicateHits += 1;
            duplicateEvents.push({
              fkName: fk.name,
              from: currentId,
              to: sourceId,
              backEdge,
              message: backEdge
                ? `检测到循环回边 ${currentId} → ${sourceId}，该记录已在待删除集合中，不重复删除。`
                : `记录 ${sourceId} 已由另一条路径纳入闭包，不重复入队。`,
            });
            continue;
          }

          pending.set(sourceId, {
            id: sourceId,
            table: sourceTable,
            rowId: String(sourceRow.id),
            row: sourceRow,
            depth: current.depth + 1,
            operation: 'DELETE',
            discoveredFrom: currentId,
          });
          queue.push(sourceId);
        }
      }
    }

    // 第二阶段：处理 SET NULL / NO ACTION / RESTRICT。
    /** @type {Map<string, any>} */
    const external = new Map();
    const effects = [];
    const blockers = [];

    const ensureExternal = (sourceTable, sourceRow, reason) => {
      const id = nodeId(sourceTable, sourceRow.id);
      if (pending.has(id)) return pending.get(id);
      if (!external.has(id)) {
        external.set(id, {
          id,
          table: sourceTable,
          rowId: String(sourceRow.id),
          row: sourceRow,
          depth: null,
          operation: reason,
        });
      }
      return external.get(id);
    };

    for (const current of pending.values()) {
      for (const ref of this.incomingReferences(current.table)) {
        const { sourceTable, fk } = ref;
        if (fk.onDelete === 'CASCADE') continue;

        const matching = this.findMatchingRows(
          this.baseRows,
          sourceTable,
          fk,
          current.row,
        );

        for (const sourceRow of matching) {
          const sourceId = nodeId(sourceTable, sourceRow.id);
          const isPending = pending.has(sourceId);
          const key = `${fk.name}|${current.id}->${sourceId}`;

          if (fk.onDelete === 'SET NULL') {
            if (isPending) {
              addEdge({
                key,
                from: current.id,
                to: sourceId,
                fkName: fk.name,
                action: fk.onDelete,
                kind: 'covered',
                label: 'SET NULL（行也删除）',
                duplicate: false,
                backEdge: false,
              });
            } else {
              ensureExternal(sourceTable, sourceRow, 'SET_NULL');
              const effect = {
                nodeId: sourceId,
                table: sourceTable,
                rowId: String(sourceRow.id),
                fkName: fk.name,
                columns: [...fk.columns],
                set: Object.fromEntries(fk.columns.map((column) => [column, null])),
              };
              if (!effects.some((item) => item.nodeId === sourceId && item.fkName === fk.name)) {
                effects.push(effect);
              }
              addEdge({
                key,
                from: current.id,
                to: sourceId,
                fkName: fk.name,
                action: fk.onDelete,
                kind: 'nullify',
                label: 'SET NULL',
                duplicate: false,
                backEdge: false,
              });
            }
            continue;
          }

          // NO ACTION / RESTRICT
          if (isPending) {
            addEdge({
              key,
              from: current.id,
              to: sourceId,
              fkName: fk.name,
              action: fk.onDelete,
              kind: 'covered',
              label: `${fk.onDelete}（引用方也删除）`,
              duplicate: false,
              backEdge: false,
            });
          } else {
            ensureExternal(sourceTable, sourceRow, 'BLOCKED');
            const blocker = {
              constraint: fk.name,
              action: fk.onDelete,
              sourceTable,
              sourceId,
              referencedTable: current.table,
              referencedId: current.rowId,
              columns: fk.columns,
              values: fk.columns.map((column) => sourceRow[column]),
              timing: this.constraintModes[fk.name] ?? fk.initially,
              message:
                this.constraintModes[fk.name] === 'DEFERRED'
                  ? `延迟外键 ${fk.name}：${sourceTable} ${sourceRow.id} 仍引用将删除的 ${current.table} ${current.rowId}；提交时会失败。`
                  : `立即外键 ${fk.name}：${sourceTable} ${sourceRow.id} 仍引用 ${current.table} ${current.rowId}。`,
            };
            if (!blockers.some((item) => item.constraint === fk.name && item.sourceId === sourceId)) {
              blockers.push(blocker);
            }
            addEdge({
              key,
              from: current.id,
              to: sourceId,
              fkName: fk.name,
              action: fk.onDelete,
              kind: 'block',
              label: `${fk.onDelete} 阻塞`,
              duplicate: false,
              backEdge: false,
            });
          }
        }
      }
    }

    const edgeList = [...edges.values()];
    const cycles = detectCycles(edgeList);

    const pendingNodes = [...pending.values()];
    const externalNodes = [...external.values()];
    const graphNodes = [...pendingNodes, ...externalNodes].map((node) => ({
      ...node,
      label: this.displayLabel(node.table, node.row),
      tableLabel: this.db.schema[node.table]?.label ?? node.table,
    }));

    // Map 插入顺序是级联发现顺序。反转后通常先删依赖方，再删被依赖方；
    // 真正的循环无法拓扑排序，由 DEFERRED 约束允许提交点统一校验。
    const physicalOrder = pendingNodes.map((node) => node.id).reverse();

    return {
      roots,
      nodes: graphNodes,
      pendingNodes,
      physicalOrder,
      edges: edgeList,
      cycles,
      effects,
      blockers,
      duplicateEvents,
      counts: {
        pendingNodes: pending.size,
        graphNodes: graphNodes.length,
        edges: edges.size,
        effects: effects.length,
        blockers: blockers.length,
        cycles: cycles.length,
        duplicateHits,
      },
    };
  }

  isAncestor(pending, currentId, candidateAncestorId) {
    let cursor = pending.get(currentId);
    const guard = new Set();
    while (cursor?.discoveredFrom && !guard.has(cursor.id)) {
      guard.add(cursor.id);
      if (cursor.discoveredFrom === candidateAncestorId) return true;
      cursor = pending.get(cursor.discoveredFrom);
    }
    return false;
  }

  materialize(plan, sourceRows = this.baseRows) {
    const draft = structuredClone(sourceRows);

    for (const effect of plan.effects) {
      const row = this.findRow(draft, effect.table, effect.rowId);
      if (row) Object.assign(row, effect.set);
    }

    for (const node of plan.pendingNodes) {
      if (!draft[node.table]) continue;
      draft[node.table] = draft[node.table].filter(
        (row) => String(row.id) !== node.rowId,
      );
    }

    return draft;
  }

  validateRows(rows, options = {}) {
    const currentModes = options.currentModes ?? null;
    const violations = [];
    let evaluations = 0;
    let constraintDefinitions = 0;

    for (const [tableName, table] of Object.entries(this.db.schema)) {
      for (const fk of table.foreignKeys) {
        constraintDefinitions += 1;
        const timing = this.constraintModes[fk.name] ?? fk.initially;
        if (currentModes && !currentModes.includes(timing)) continue;

        const referencedRows = rows[fk.referencedTable] ?? [];
        for (const row of rows[tableName] ?? []) {
          evaluations += 1;
          const values = fk.columns.map((column) => row[column]);
          // SQL MATCH SIMPLE：任意外键列为 NULL 时不检查。
          if (values.some((value) => value === null || value === undefined)) continue;

          const exists = referencedRows.some((refRow) =>
            fk.referencedColumns.every(
              (column, index) => String(refRow[column]) === String(values[index]),
            ),
          );

          if (!exists) {
            violations.push({
              code: 'DEFERRED_FK_VIOLATION',
              constraint: fk.name,
              timing,
              sourceTable: tableName,
              rowId: String(row.id),
              columns: fk.columns,
              values,
              referencedTable: fk.referencedTable,
              referencedColumns: fk.referencedColumns,
              onDelete: fk.onDelete,
              message: `${timing === 'DEFERRED' ? '延迟外键' : '外键'} ${fk.name} 校验失败：${tableName} ${row.id} 的 (${fk.columns.join(', ')}) = (${values.join(', ')}) 在 ${fk.referencedTable} 中不存在。`,
            });
          }
        }
      }
    }

    return {
      valid: violations.length === 0,
      violations,
      evaluations,
      constraintDefinitions,
      checkedAt: currentModes?.includes('IMMEDIATE') && currentModes.length === 1
        ? 'statement'
        : 'commit',
    };
  }

  commit(options = {}) {
    if (this.status !== 'active') {
      const error = new Error(`事务状态不可提交：${this.status}`);
      error.code = 'TRANSACTION_CLOSED';
      error.status = 409;
      throw error;
    }

    const crashAfterDelete =
      options.crashAfterDelete === undefined || options.crashAfterDelete === null
        ? null
        : Number(options.crashAfterDelete);

    const plan = this.buildPlan(this.roots);
    this.lastPlan = plan;

    // 提交点校验：基于“应用全部删除/置空后的完整快照”检查所有当前约束。
    const candidate = this.materialize(plan, this.baseRows);
    const validation = this.validateRows(candidate);
    if (!validation.valid) {
      this.status = 'validation_failed';
      throw new ConstraintViolationError(validation.violations, validation);
    }

    if (plan.pendingNodes.length === 0 && plan.effects.length === 0) {
      this.status = 'committed';
      return {
        ok: true,
        kind: 'committed',
        noop: true,
        txId: this.id,
        version: this.db.version,
        message: '事务中没有删除或 SET NULL 变更；空提交通过校验，但不会推进已提交版本。',
        plan,
        validation,
        events: [],
        committed: this.db.committedSnapshot(),
      };
    }

    // 物理执行模拟。所有操作只作用于私有 shadow，不触碰 this.db.committed。
    const shadow = structuredClone(this.baseRows);
    const events = [];

    for (let index = 0; index < plan.physicalOrder.length; index += 1) {
      const id = plan.physicalOrder[index];
      const { table, id: rowId } = parseNodeId(id);
      shadow[table] = shadow[table].filter((row) => String(row.id) !== rowId);
      events.push({
        seq: index + 1,
        phase: 'delete-shadow',
        nodeId: id,
        table,
        rowId,
        duplicate: false,
        message: `第 ${index + 1} 步：从事务草稿删除 ${table} ${rowId}（集合中仅一次）。`,
      });

      if (crashAfterDelete !== null && crashAfterDelete === index + 1) {
        this.status = 'crashed';
        throw new SimulatedCrashError(
          `模拟崩溃：已完成第 ${index + 1} 次唯一行删除，尚未到达原子提交点。`,
          events,
        );
      }
    }

    for (const effect of plan.effects) {
      const row = this.findRow(shadow, effect.table, effect.rowId);
      if (row) Object.assign(row, effect.set);
      events.push({
        seq: events.length + 1,
        phase: 'nullify-shadow',
        nodeId: effect.nodeId,
        table: effect.table,
        rowId: effect.rowId,
        message: `执行 ${effect.fkName} 的 SET NULL：${effect.table} ${effect.rowId}.${effect.columns.join(', ')} = NULL。`,
      });
    }

    // 与校验草稿做一次结构一致性确认，然后一次性发布。
    if (JSON.stringify(shadow) !== JSON.stringify(candidate)) {
      // 理论不可达；保留它可以防止实现漂移导致发布未校验状态。
      throw new Error('提交中止：物理草稿与已校验快照不一致。');
    }

    this.status = 'committed';
    return this.db.installCommittedSnapshot(this, shadow, plan, validation, events);
  }

  view() {
    const plan = this.lastPlan ?? this.buildPlan(this.roots);
    this.lastPlan = plan;
    return {
      id: this.id,
      status: this.status,
      baseVersion: this.baseVersion,
      roots: this.roots,
      constraintModes: this.constraintModes,
      plan,
    };
  }
}

export { isPlainObject };
