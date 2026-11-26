# 循环关系存储实验室

一个零外部依赖的受限关系存储练习系统。它用可阅读的 JavaScript 实现了：

- 表级循环外键与行级循环引用；
- `DEFERRABLE INITIALLY DEFERRED` 外键，在 `COMMIT` 时按最终快照统一校验；
- `ON DELETE CASCADE` 闭包计算与 `ON DELETE SET NULL`；
- 用 `Map`/集合对待删除节点去重，循环不会造成重复入队或重复删除；
- 事务私有快照/草稿，提交点原子切换；
- 可注入“第 N 次唯一行删除后崩溃”，崩溃后丢弃草稿并整笔恢复；
- Web 界面展示事务内待删除图、循环边、物理删除顺序、提交违规和失败后真实保留的 JSON 记录。

## 运行

要求 Node.js >= 20，无需安装依赖。

```bash
npm start
# 默认 http://localhost:3000
```

可通过环境变量改端口：

```bash
PORT=4173 npm start
```

运行测试：

```bash
npm test
```

## 推荐演示路径

页面顶部提供了一键场景：

1. **延迟 FK 提交失败：删除 `employees:emp-ice`**  
   待删除集合包含 `emp-ice`、`emp-bao`、`emp-chen`，但 `departments:dep-alpine.head_id`
   仍延迟引用 `emp-ice`。点击“提交并执行提交时校验”后，会出现 FK 违规；
   事务整笔撤回，右下方面板从真实已提交快照重新读取并证明三条员工记录仍存在。

2. **员工循环：`emp-o` ↔ `emp-uro`**  
   两人的 `manager_id` 互相引用。图中紫色虚线是 SCC 检测出的循环边；
   “避免重复”计数会增加，但物理删除顺序中每个节点只出现一次。

3. **评论循环：`cmt-a` ↔ `cmt-b`**  
   删除 `cmt-a` 会得到恰好三条唯一删除：`cmt-a`、`cmt-b`、`cmt-c`。
   循环引用 `cmt-a` 时只记录重复访问，不再次入队。

4. **成功级联：删除 `departments:dep-alpine`**  
   部门、员工、项目、任务共 7 条记录构成完整闭包；部门负责人也在闭包内，
   因此提交时所有外键检查通过，已提交版本从 v1 前进到 v2。

5. **崩溃演练：`departments:dep-loop`**  
   默认在第 2 次 shadow 删除后注入崩溃。接口和界面会返回已执行的部分步骤、
   丢弃的草稿写入数以及未变化的已提交版本；重新读取真实表可看到所有记录仍在。

## 核心模型

```text
已提交快照 committed vN
        │  BEGIN：structuredClone 得到事务基线
        ▼
事务 Transaction
  ├─ roots：用户显式请求删除的根节点
  ├─ buildPlan()：沿 CASCADE 外键做 BFS，pending Map 去重
  ├─ effects：SET NULL 变更
  ├─ blockers：NO ACTION / RESTRICT 剩余引用
  └─ commit()
       ├─ materialize() 生成最终候选快照
       ├─ validateRows() 在 COMMIT 点检查外键
       ├─ 在私有 shadow 上逐步执行唯一删除（可注入崩溃）
       └─ 全部成功后一次性把 committed 切换为新快照 vN+1
```

因为已提交状态在最后一步之前完全不被修改，所以删除中途抛出
`SimulatedCrashError` 时，只需丢弃事务对象和 shadow 草稿；不存在“删除一半”的
已提交表。这比逐行直接改真实表再尝试补偿更安全，也等价于快照/MVCC 形式的原子提交。

## HTTP API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/health` | 健康检查 |
| `GET` | `/api/state` | 模式、已提交快照、版本、审计事件 |
| `POST` | `/api/reset` | 恢复练习种子数据 |
| `POST` | `/api/tx` | 开启事务 |
| `GET` | `/api/tx/:id` | 读取事务和待删除图 |
| `POST` | `/api/tx/:id/deletions` | 加入一个删除根并计算闭包 |
| `POST` | `/api/tx/:id/constraints` | 修改约束检查时机 |
| `POST` | `/api/tx/:id/commit` | 提交；body 可传 `{ "crashAfterDelete": 2 }` |
| `POST` | `/api/tx/:id/rollback` | 显式回滚 |

提交校验失败返回 `422`，崩溃恢复结果返回 `409`；响应体均包含
`committed` 真实快照，便于界面或测试核对失败后保留的数据。

## 代码结构

```text
src/schema.js       受限模式、循环外键和种子数据
src/database.js     快照事务、级联闭包、SCC、校验和崩溃注入
src/server.js       零依赖 HTTP 服务与静态资源
public/index.html   页面骨架
public/styles.css   样式
public/app.js       图谱布局、交互、报告和真实快照渲染
test/               Node 内置测试运行器用例
```
