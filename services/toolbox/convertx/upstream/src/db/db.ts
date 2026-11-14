import { Database } from "bun:sqlite";
import { mkdirSync, lstatSync, existsSync } from "node:fs";
import { resolve } from "node:path";

export function initializeDatabase(db: Database): void {
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      storage_dir TEXT NOT NULL,
      date_created TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'not started',
      num_files INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS jobs_owner ON jobs(user_id, id);
    CREATE TABLE IF NOT EXISTS file_names (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      file_name TEXT NOT NULL,
      input_file_name TEXT NOT NULL,
      output_file_name TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'uploaded',
      error TEXT NOT NULL DEFAULT ''
    );
    PRAGMA journal_mode = WAL;
    PRAGMA user_version = 1;
  `);
  db.query("UPDATE jobs SET status = 'interrupted' WHERE status IN ('pending', 'in progress')").run();
  db.query("UPDATE file_names SET status = 'interrupted', error = '服务已重启，请新建任务重试。' WHERE status IN ('pending', 'in progress')").run();
}

const workspace = resolve(process.env.WORKSPACE_ROOT ?? "/workspace");
const service = resolve(workspace, "service");
mkdirSync(service, { recursive: true });
for (const path of [workspace, service]) {
  if (lstatSync(path).isSymbolicLink()) throw new Error("工作区不能为链接。");
}
const dbFile = resolve(service, "convertx.sqlite");
for (const path of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
  if (existsSync(path) && (lstatSync(path).isSymbolicLink() || lstatSync(path).nlink !== 1)) throw new Error("数据库文件不能为链接。");
}
const db = new Database(dbFile, { create: true, strict: true });
initializeDatabase(db);
export default db;
