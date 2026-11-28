#!/usr/bin/env node
/**
 * workspace 归属一次性迁移（2026-11-23 修复 · 方向 B「全链路统一为当前 server identity」）。
 *
 * 背景：standalone server 的任务库/会话库混存三种 key 形态——①workspace_key=路径且
 * workspace_identity=NULL（path 形态）；②remote:server:<旧serverId>:<path>（serverId
 * 漂移的历史 identity）；③当前 serverId 的 identity。CLI 侧按 identity 校验持久会话
 * 归属，形态分裂导致「Request workspace is not owned by this CLI」与同路径双 runtime。
 *
 * 本脚本把两库统一为 remote:server:<当前 serverId>:<root_path>：
 * - tasks-index.sqlite：tasks 键/身份、meta_json.$.workspaceIdentity、
 *   task_group_admissions / session_creation_commands / task_group_view_node_orders.node_key
 *   按 task_id 关联重写；projects/tasks.host_id 归一为当前 host；hosts 清理失引用旧 host。
 * - cli/db/db.sqlite：session.workspace_id NULL → 按会话 path 派生 identity。
 *
 * 运行要求（必须满足，脚本不再重复检查进程）：
 * - 先停 server 容器（运行中的 server 持有 WAL、聊天 CLI runtime 内存里是旧 key）；
 * - 在数据卷所在容器/一次性容器内以 node 运行（node:sqlite，Node >= 22.5）；
 * - 绝不针对宿主 ~/.zcode 执行（本 fork 铁律）。
 *
 * 用法：
 *   node migrate-workspace-identity.mjs --server-id <server-id> [--data-dir /data/home]
 *
 * 备份：两库各生成 VACUUM INTO 快照到 <data-dir>/.zcode/backup/（一致性快照，含 WAL）。
 * 断言：迁移后逐项计数，任何残留非 0 即 exit 1（FP-3 不可省）。
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1 || index + 1 >= process.argv.length) return fallback;
  return process.argv[index + 1];
}

const serverId = arg("server-id");
if (!serverId) {
  console.error("usage: migrate-workspace-identity.mjs --server-id <id> [--data-dir /data/home]");
  process.exit(2);
}
const dataDir = arg("data-dir", "/data/home");
const prefix = `remote:server:${serverId}`;
const ownerHost = prefix; // remote:server:<id> 即 owner host id（同 node.ts projectStorageHostId）
const tasksDbPath = join(dataDir, ".zcode/v2/tasks-index.sqlite");
const cliDbPath = join(dataDir, ".zcode/cli/db/db.sqlite");
const backupDir = join(dataDir, ".zcode/backup");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");

mkdirSync(backupDir, { recursive: true });

const report = { serverId, dataDir, backups: {}, before: {}, steps: {}, assertions: {} };

function count(db, sql, ...params) {
  return Number(db.prepare(sql).get(...params).n);
}

/** VACUUM INTO 一致性快照（等价 sqlite3 .backup；node:sqlite 无 backup API）。 */
function backup(db, target) {
  db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
}

const tasks = new DatabaseSync(tasksDbPath);
const cli = new DatabaseSync(cliDbPath);
try {
  // ── 备份（停机后仍做一致性快照，杜绝单拷主文件漏 WAL）──
  backup(tasks, join(backupDir, `tasks-index.pre-identity.${stamp}.sqlite`));
  backup(cli, join(backupDir, `cli-db.pre-identity.${stamp}.sqlite`));
  report.backups = {
    tasksIndex: `tasks-index.pre-identity.${stamp}.sqlite`,
    cli: `cli-db.pre-identity.${stamp}.sqlite`,
  };

  // ── 迁移前预检与统计（FP-1：重名预检必须为空，UNIQUE(host_id,name) 会挡 host 归一）──
  report.before.duplicateProjectNames = count(
    tasks,
    `SELECT count(*) n FROM (SELECT name FROM projects WHERE deleted=0 GROUP BY name HAVING count(*)>1)`,
  );
  if (report.before.duplicateProjectNames > 0) {
    console.error(
      "预检失败：projects 存在同名未删除项目，host 归一会撞 UNIQUE(host_id,name)。先手工合并再迁移。",
    );
    process.exit(1);
  }
  report.before.tasks = count(tasks, "SELECT count(*) n FROM tasks");
  report.before.tasksIdentityNull = count(
    tasks,
    "SELECT count(*) n FROM tasks WHERE workspace_identity IS NULL",
  );
  report.before.tasksStaleHost = count(
    tasks,
    "SELECT count(*) n FROM tasks WHERE host_id LIKE 'remote:server:%' AND host_id<>?",
    ownerHost,
  );
  report.before.projectsStaleHost = count(
    tasks,
    "SELECT count(*) n FROM projects WHERE host_id LIKE 'remote:server:%' AND host_id<>?",
    ownerHost,
  );
  report.before.cliSessionsWorkspaceNull = count(
    cli,
    "SELECT count(*) n FROM session WHERE workspace_id IS NULL AND path IS NOT NULL",
  );

  // ── tasks-index 迁移（单事务；对齐方案 FP-2 演练 SQL + meta_json 补身份）──
  tasks.exec("PRAGMA foreign_keys=ON");
  tasks.exec("BEGIN IMMEDIATE");
  try {
    tasks
      .prepare(
        `UPDATE tasks SET workspace_identity=?||':'||root_path, workspace_key=?||':'||root_path
         WHERE workspace_identity IS NULL AND root_path IS NOT NULL`,
      )
      .run(prefix, prefix);
    report.steps.tasksIdentityBackfilled = Number(tasks.prepare("SELECT changes() AS c").get().c);

    tasks
      .prepare(
        `UPDATE tasks SET meta_json=json_set(meta_json,'$.workspaceIdentity',workspace_identity)
         WHERE json_valid(meta_json) AND json_extract(meta_json,'$.workspaceIdentity') IS NULL
           AND workspace_identity IS NOT NULL`,
      )
      .run();
    report.steps.metaIdentityBackfilled = Number(tasks.prepare("SELECT changes() AS c").get().c);

    tasks
      .prepare(
        `UPDATE session_creation_commands AS s
         SET workspace_key=(SELECT t.workspace_key FROM tasks t WHERE t.task_id=s.session_id LIMIT 1)
         WHERE EXISTS(SELECT 1 FROM tasks t WHERE t.task_id=s.session_id)`,
      )
      .run();
    report.steps.sccRekeyed = Number(tasks.prepare("SELECT changes() AS c").get().c);

    tasks
      .prepare(
        `UPDATE task_group_admissions AS a
         SET workspace_key=(SELECT t.workspace_key FROM tasks t WHERE t.task_id=a.task_id LIMIT 1)
         WHERE EXISTS(SELECT 1 FROM tasks t WHERE t.task_id=a.task_id)`,
      )
      .run();
    report.steps.admissionsRekeyed = Number(tasks.prepare("SELECT changes() AS c").get().c);

    tasks
      .prepare(
        `UPDATE task_group_view_node_orders
         SET node_key=json_array(
           (SELECT t.workspace_key FROM tasks t WHERE t.task_id=json_extract(task_group_view_node_orders.node_key,'$[1]') LIMIT 1),
           json_extract(node_key,'$[1]'))
         WHERE node_type='task'
           AND EXISTS(SELECT 1 FROM tasks t WHERE t.task_id=json_extract(task_group_view_node_orders.node_key,'$[1]'))`,
      )
      .run();
    report.steps.nodeOrdersRekeyed = Number(tasks.prepare("SELECT changes() AS c").get().c);

    tasks
      .prepare(`UPDATE projects SET host_id=? WHERE host_id LIKE 'remote:server:%' AND host_id<>?`)
      .run(ownerHost, ownerHost);
    tasks
      .prepare(`UPDATE tasks SET host_id=? WHERE host_id LIKE 'remote:server:%' AND host_id<>?`)
      .run(ownerHost, ownerHost);
    report.steps.hostsNormalized = Number(tasks.prepare("SELECT changes() AS c").get().c);

    tasks
      .prepare(
        `DELETE FROM hosts WHERE host_id LIKE 'remote:server:%' AND host_id<>?
         AND NOT EXISTS(SELECT 1 FROM projects p WHERE p.host_id=hosts.host_id)
         AND NOT EXISTS(SELECT 1 FROM tasks t WHERE t.host_id=hosts.host_id)
         AND NOT EXISTS(SELECT 1 FROM remote_project_entries e WHERE e.host_id=hosts.host_id)`,
      )
      .run(ownerHost);
    report.steps.staleHostsDeleted = Number(tasks.prepare("SELECT changes() AS c").get().c);

    tasks.exec("COMMIT");
  } catch (error) {
    tasks.exec("ROLLBACK");
    throw error;
  }

  // ── CLI 会话库迁移 ──
  cli.exec("BEGIN IMMEDIATE");
  try {
    cli
      .prepare(
        `UPDATE session SET workspace_id=?||':'||path WHERE workspace_id IS NULL AND path IS NOT NULL`,
      )
      .run(prefix);
    report.steps.cliSessionsBackfilled = Number(cli.prepare("SELECT changes() AS c").get().c);
    cli.exec("COMMIT");
  } catch (error) {
    cli.exec("ROLLBACK");
    throw error;
  }

  // ── 迁移后断言（FP-3：全部必须为 0）──
  report.assertions.tasksKeyMismatch = count(
    tasks,
    `SELECT count(*) n FROM tasks WHERE workspace_key<>?||':'||root_path OR workspace_identity IS NULL`,
    prefix,
  );
  report.assertions.tasksMetaIdentityMissing = count(
    tasks,
    `SELECT count(*) n FROM tasks WHERE json_valid(meta_json) AND json_extract(meta_json,'$.workspaceIdentity') IS NULL`,
  );
  report.assertions.admissionsKeyMismatch = count(
    tasks,
    `SELECT count(*) n FROM task_group_admissions WHERE workspace_key IS NULL OR workspace_key NOT LIKE ?`,
    `${prefix}:%`,
  );
  report.assertions.sccKeyMismatch = count(
    tasks,
    `SELECT count(*) n FROM session_creation_commands WHERE workspace_key IS NULL OR workspace_key NOT LIKE ?`,
    `${prefix}:%`,
  );
  report.assertions.nodeOrderKeyMismatch = count(
    tasks,
    `SELECT count(*) n FROM task_group_view_node_orders WHERE node_type='task'
       AND (json_extract(node_key,'$[0]') IS NULL OR json_extract(node_key,'$[0]') NOT LIKE ?)`,
    `${prefix}:%`,
  );
  report.assertions.tasksStaleHost = count(
    tasks,
    `SELECT count(*) n FROM tasks WHERE host_id LIKE 'remote:server:%' AND host_id<>?`,
    ownerHost,
  );
  report.assertions.projectsStaleHost = count(
    tasks,
    `SELECT count(*) n FROM projects WHERE host_id LIKE 'remote:server:%' AND host_id<>?`,
    ownerHost,
  );
  report.assertions.staleHostRows = count(
    tasks,
    `SELECT count(*) n FROM hosts WHERE host_id LIKE 'remote:server:%' AND host_id<>?`,
    ownerHost,
  );
  report.assertions.cliSessionsWorkspaceNull = count(
    cli,
    "SELECT count(*) n FROM session WHERE workspace_id IS NULL AND path IS NOT NULL",
  );
  report.assertions.tasksIntegrity = String(
    tasks.prepare("PRAGMA integrity_check").get().integrity_check,
  );
  report.assertions.tasksForeignKeyCheck = count(
    tasks,
    "SELECT count(*) n FROM pragma_foreign_key_check",
  );
  report.assertions.cliIntegrity = String(
    cli.prepare("PRAGMA integrity_check").get().integrity_check,
  );

  const failures = Object.entries(report.assertions).filter(
    ([, value]) => value !== 0 && value !== "ok",
  );
  report.result = failures.length === 0 ? "PASS" : "FAIL";
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = failures.length === 0 ? 0 : 1;
} finally {
  tasks.close();
  cli.close();
}
