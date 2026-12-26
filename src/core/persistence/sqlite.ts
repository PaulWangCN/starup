/**
 * 轻量 SQLite 适配层：Web 控制台与 CLI 统一走 Node 内置的 node:sqlite。
 *
 * 为什么不用 better-sqlite3：它是需要按 Electron ABI 重编译的原生模块，桌面端
 * 分发时一旦 ABI 或平台预编译包不匹配，应用会直接停在启动阶段。node:sqlite 随
 * Node / Electron 内置，Windows 与 macOS 无需编译工具链。本文件只补回现有存储
 * 层用到的 better-sqlite3 语法糖（pragma / transaction）与命名参数兼容行为。
 */
import { DatabaseSync, StatementSync } from 'node:sqlite';

/** 与 better-sqlite3 对齐的宽松语句类型：命名参数对象允许携带额外字段与布尔值。 */
export interface SqliteStatement {
  run(...params: any[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: any[]): any;
  all(...params: any[]): any[];
  iterate(...params: any[]): IterableIterator<any>;
}

class Database {
  private readonly db: DatabaseSync;
  private txDepth = 0;
  /**
   * 进程内写版本：每次成功的 run()/exec() 自增。Web 控制台据此判断按库内容推导的只读视图是否仍可复用，
   * 避免在每次轮询时重复扫计划/步骤/事件，同时保证本连接写入后下一次读取立即看到最新结果。
   */
  private writeVersion = 0;

  get version(): number {
    return this.writeVersion;
  }

  constructor(filename: string) {
    this.db = new DatabaseSync(filename);
    // 与 better-sqlite3 默认值保持一致：外键开启、写锁冲突等待 5s。
    this.db.exec('PRAGMA busy_timeout = 5000');
  }

  pragma(source: string): unknown {
    const sql = `PRAGMA ${source}`;
    if (source.includes('=') || source.includes('(')) {
      this.db.exec(sql);
      return undefined;
    }
    return this.db.prepare(sql).all();
  }

  prepare(sql: string): SqliteStatement {
    const statement = this.db.prepare(sql);
    statement.setAllowBareNamedParameters(true);
    statement.setAllowUnknownNamedParameters(true);
    return {
      run: (...params: any[]) => {
        const result = statement.run(...params) as { changes: number; lastInsertRowid: number | bigint };
        this.writeVersion += 1;
        return result;
      },
      get: (...params: any[]) => statement.get(...params),
      all: (...params: any[]) => statement.all(...params),
      iterate: (...params: any[]) => statement.iterate(...params),
    };
  }

  exec(sql: string): void {
    this.db.exec(sql);
    this.writeVersion += 1;
  }

  transaction<F extends (...args: any[]) => any>(fn: F): F {
    const wrapped = (...args: any[]) => {
      const depth = this.txDepth;
      const savepoint = `starup_tx_${depth}`;
      this.db.exec(depth === 0 ? 'BEGIN' : `SAVEPOINT ${savepoint}`);
      this.txDepth += 1;
      try {
        const result = fn(...args);
        this.db.exec(depth === 0 ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (err) {
        try {
          if (depth === 0) {
            if (this.db.isTransaction) this.db.exec('ROLLBACK');
          } else {
            this.db.exec(`ROLLBACK TO ${savepoint}`);
            this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
          }
        } catch {
          // 保留原始异常；连接由上层统一关闭。
        }
        throw err;
      } finally {
        this.txDepth -= 1;
      }
    };
    return wrapped as F;
  }

  close(): void {
    this.db.close();
  }
}

export type SqliteDatabase = Database;
export type { StatementSync };

export default Database;
