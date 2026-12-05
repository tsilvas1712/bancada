import * as fs from 'fs';
import * as path from 'path';
import initSqlJs, { Database, SqlJsStatic } from 'sql.js';
import { ConnectionConfig, Driver, DriverOptions, ExecContext, NodeData, QueryResult } from '../types';
import { errorResult, shortTitle, splitSql, toCell } from './util';

let sqlJs: Promise<SqlJsStatic> | undefined;

/**
 * SQLite via sql.js (WebAssembly): não precisa de binário nativo, então funciona
 * em qualquer versão do VS Code. O arquivo é lido na conexão e regravado após escritas.
 */
export class SqliteDriver implements Driver {
  readonly language = 'sql' as const;
  private db?: Database;
  private file: string;
  private mtime = 0;

  constructor(cfg: ConnectionConfig, private opts: DriverOptions) {
    if (!cfg.file) throw new Error('Informe o arquivo do banco SQLite.');
    this.file = path.isAbsolute(cfg.file) ? cfg.file : path.resolve(opts.baseDir || process.cwd(), cfg.file);
  }

  async connect() {
    sqlJs ??= initSqlJs({ locateFile: (f: string) => path.join(this.opts.assetsDir, f) });
    const SQL = await sqlJs;
    this.load(SQL);
  }

  private load(SQL: SqlJsStatic) {
    this.db?.close();
    if (fs.existsSync(this.file)) {
      this.db = new SQL.Database(fs.readFileSync(this.file));
      this.mtime = fs.statSync(this.file).mtimeMs;
    } else {
      this.db = new SQL.Database();
      this.mtime = 0;
    }
  }

  /** Recarrega se outro programa alterou o arquivo. */
  private async fresh(): Promise<Database> {
    if (!this.db) await this.connect();
    else if (fs.existsSync(this.file) && fs.statSync(this.file).mtimeMs !== this.mtime) this.load(await sqlJs!);
    return this.db!;
  }

  private persist() {
    if (!this.db) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, Buffer.from(this.db.export()));
    this.mtime = fs.statSync(this.file).mtimeMs;
  }

  async close() {
    this.db?.close();
    this.db = undefined;
  }

  private all(db: Database, sql: string, params: (string | number)[] = []) {
    const st = db.prepare(sql, params);
    const out: Record<string, unknown>[] = [];
    while (st.step()) out.push(st.getAsObject());
    st.free();
    return out;
  }

  async children(parent?: NodeData): Promise<NodeData[]> {
    const db = await this.fresh();
    if (!parent) {
      const rows = this.all(db, "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name");
      return rows.map((r) => {
        const isView = r.type === 'view';
        return {
          kind: isView ? 'view' : 'table',
          label: String(r.name),
          description: isView ? 'view' : undefined,
          path: { table: String(r.name) },
          expandable: true,
          openable: true,
          icon: isView ? 'eye' : 'table',
        } as NodeData;
      });
    }
    if (parent.kind === 'table' || parent.kind === 'view') {
      const rows = this.all(db, `PRAGMA table_info(${id(parent.path.table)})`);
      return rows.map((r) => ({
        kind: 'column',
        label: String(r.name),
        description: `${r.type || 'any'}${r.notnull ? ' not null' : ''}`,
        tooltip: r.dflt_value != null ? `default: ${r.dflt_value}` : undefined,
        path: { ...parent.path, column: String(r.name) },
        expandable: false,
        icon: r.pk ? 'key' : 'symbol-field',
      }));
    }
    return [];
  }

  openQuery(node: NodeData, limit: number) {
    return `SELECT * FROM ${id(node.path.table)} LIMIT ${limit};`;
  }

  async schemaInfo() {
    const db = await this.fresh();
    const tables = this.all(db, "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'");
    return tables.map((t) => ({
      name: String(t.name),
      columns: this.all(db, `PRAGMA table_info(${id(String(t.name))})`).map((c) => String(c.name)),
    }));
  }

  async execute(text: string, ctx: ExecContext): Promise<QueryResult[]> {
    const results: QueryResult[] = [];
    let db: Database;
    try {
      db = await this.fresh();
    } catch (e) {
      return [errorResult('Conexão', e)];
    }
    let wrote = false;
    for (const st of splitSql(text)) {
      const t = Date.now();
      try {
        const stmt = db.prepare(st.text);
        const columns = stmt.getColumnNames();
        const rows: unknown[][] = [];
        let truncated = false;
        while (stmt.step()) {
          if (rows.length >= ctx.maxRows) {
            truncated = true;
            break;
          }
          rows.push(stmt.get());
        }
        stmt.free();
        const ms = Date.now() - t;
        if (columns.length) {
          results.push({ title: shortTitle(st.text), columns, rows: rows.map((r) => r.map(toCell)), durationMs: ms, truncated });
        } else {
          const changes = db.getRowsModified();
          wrote = true;
          results.push({ title: shortTitle(st.text), columns: [], rows: [], affectedRows: changes, message: `${changes} linha(s) afetada(s)`, durationMs: ms });
        }
      } catch (e) {
        results.push(errorResult(shortTitle(st.text), e, Date.now() - t));
        break;
      }
    }
    if (wrote) {
      try {
        this.persist();
      } catch (e) {
        results.push(errorResult('Gravar arquivo', e));
      }
    }
    return results;
  }
}

function id(name: string) {
  return '"' + name.replace(/"/g, '""') + '"';
}
