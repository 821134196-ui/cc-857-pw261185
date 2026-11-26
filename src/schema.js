/**
 * 练习库的受限关系模式。
 *
 * 这里故意保留两类循环：
 * 1. 表级循环：departments.head_id -> employees，employees.department_id -> departments。
 * 2. 行级循环：emp-o.manager_id <-> emp-uro.manager_id；cmt-a <-> cmt-b。
 *
 * 循环引用相关外键标记为 DEFERRABLE INITIALLY DEFERRED，
 * 因此允许在同一事务中先造成“暂时悬空”，直到 COMMIT 时才校验。
 */

export const SCHEMA_VERSION = 'lab-v1';

export const SCHEMA = {
  departments: {
    label: '部门',
    primaryKey: ['id'],
    columns: [
      { name: 'id', label: 'ID' },
      { name: 'name', label: '名称' },
      { name: 'head_id', label: '负责人 ID' },
    ],
    foreignKeys: [
      {
        name: 'fk_department_head',
        columns: ['head_id'],
        referencedTable: 'employees',
        referencedColumns: ['id'],
        onDelete: 'NO ACTION',
        deferrable: true,
        initially: 'DEFERRED',
        description: '部门负责人。延迟到提交时检查，因此可以在事务内先删除负责人。',
      },
    ],
  },

  employees: {
    label: '员工',
    primaryKey: ['id'],
    columns: [
      { name: 'id', label: 'ID' },
      { name: 'name', label: '姓名' },
      { name: 'department_id', label: '部门 ID' },
      { name: 'manager_id', label: '经理 ID' },
    ],
    foreignKeys: [
      {
        name: 'fk_employee_department',
        columns: ['department_id'],
        referencedTable: 'departments',
        referencedColumns: ['id'],
        onDelete: 'CASCADE',
        deferrable: true,
        initially: 'IMMEDIATE',
        description: '删除部门会级联删除部门内员工。',
      },
      {
        name: 'fk_employee_manager',
        columns: ['manager_id'],
        referencedTable: 'employees',
        referencedColumns: ['id'],
        onDelete: 'CASCADE',
        deferrable: true,
        initially: 'DEFERRED',
        description: '删除经理会级联删除其下属；下属关系允许形成行级循环。',
      },
    ],
  },

  projects: {
    label: '项目',
    primaryKey: ['id'],
    columns: [
      { name: 'id', label: 'ID' },
      { name: 'name', label: '项目名' },
      { name: 'department_id', label: '部门 ID' },
    ],
    foreignKeys: [
      {
        name: 'fk_project_department',
        columns: ['department_id'],
        referencedTable: 'departments',
        referencedColumns: ['id'],
        onDelete: 'CASCADE',
        deferrable: false,
        initially: 'IMMEDIATE',
        description: '删除部门会级联删除项目。',
      },
    ],
  },

  tasks: {
    label: '任务',
    primaryKey: ['id'],
    columns: [
      { name: 'id', label: 'ID' },
      { name: 'title', label: '标题' },
      { name: 'project_id', label: '项目 ID' },
      { name: 'owner_id', label: '负责人 ID' },
    ],
    foreignKeys: [
      {
        name: 'fk_task_project',
        columns: ['project_id'],
        referencedTable: 'projects',
        referencedColumns: ['id'],
        onDelete: 'CASCADE',
        deferrable: false,
        initially: 'IMMEDIATE',
        description: '删除项目会级联删除任务。',
      },
      {
        name: 'fk_task_owner',
        columns: ['owner_id'],
        referencedTable: 'employees',
        referencedColumns: ['id'],
        onDelete: 'SET NULL',
        deferrable: true,
        initially: 'IMMEDIATE',
        description: '删除员工后，任务负责人字段置空，任务本身保留。',
      },
    ],
  },

  comments: {
    label: '评论',
    primaryKey: ['id'],
    columns: [
      { name: 'id', label: 'ID' },
      { name: 'body', label: '内容' },
      { name: 'parent_id', label: '父评论 ID' },
    ],
    foreignKeys: [
      {
        name: 'fk_comment_parent',
        columns: ['parent_id'],
        referencedTable: 'comments',
        referencedColumns: ['id'],
        onDelete: 'CASCADE',
        deferrable: true,
        initially: 'DEFERRED',
        description: '删除父评论会级联删除回复；种子数据中故意包含 A/B 循环回复。',
      },
    ],
  },
};

export const TABLE_ORDER = [
  'departments',
  'employees',
  'projects',
  'tasks',
  'comments',
];

export function createSeedRows() {
  return {
    departments: [
      { id: 'dep-alpine', name: '高山平台中心', head_id: 'emp-ice' },
      { id: 'dep-orbit', name: '星河数据平台', head_id: 'emp-nova' },
      { id: 'dep-loop', name: '循环系统实验室', head_id: 'emp-o' },
    ],
    employees: [
      { id: 'emp-ice', name: '艾思', department_id: 'dep-alpine', manager_id: null },
      { id: 'emp-bao', name: '包北', department_id: 'dep-alpine', manager_id: 'emp-ice' },
      { id: 'emp-chen', name: '陈岚', department_id: 'dep-alpine', manager_id: 'emp-ice' },
      { id: 'emp-nova', name: '许诺', department_id: 'dep-orbit', manager_id: null },
      { id: 'emp-mu', name: '穆青', department_id: 'dep-orbit', manager_id: 'emp-nova' },
      { id: 'emp-o', name: '欧回', department_id: 'dep-loop', manager_id: 'emp-uro' },
      { id: 'emp-uro', name: '游若', department_id: 'dep-loop', manager_id: 'emp-o' },
    ],
    projects: [
      { id: 'prj-atlas', name: 'Atlas 删除闭包', department_id: 'dep-alpine' },
      { id: 'prj-orbit', name: 'Orbit 指标', department_id: 'dep-orbit' },
      { id: 'prj-ouroboros', name: 'Ouroboros 恢复演练', department_id: 'dep-loop' },
    ],
    tasks: [
      { id: 'task-1', title: '计算级联闭包', project_id: 'prj-atlas', owner_id: 'emp-ice' },
      { id: 'task-2', title: '绘制待删除图', project_id: 'prj-atlas', owner_id: 'emp-bao' },
      { id: 'task-3', title: '注入中途崩溃', project_id: 'prj-ouroboros', owner_id: 'emp-o' },
      { id: 'task-4', title: '展示延迟约束', project_id: 'prj-orbit', owner_id: 'emp-mu' },
    ],
    comments: [
      { id: 'cmt-a', body: 'A：这条回复 B', parent_id: 'cmt-b' },
      { id: 'cmt-b', body: 'B：这条回复 A', parent_id: 'cmt-a' },
      { id: 'cmt-c', body: 'C：回复 A', parent_id: 'cmt-a' },
    ],
  };
}
