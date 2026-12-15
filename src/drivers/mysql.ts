import * as mysql from 'mysql2/promise';
import { ConnectionConfig, Driver, ExecContext, NodeData, QueryResult } from '../types';
import { errorResult, shortTitle, splitSql, toCell } from './util';

const SYSTEM_DBS = new Set(['information_schema', 'performance_schema', 'mysql', 'sys']);

/** MySQL e MariaDB. */
export class MysqlDriver implements Driver {
  readonly language = 'sql' as const;
  private pool?: mysql.Pool;
  /** Conexão dedicada ao console: mantém USE, variáveis e transações entre execuções. */
  private session?: mysql.Connection;
  private sessionDb?: string;

  constructor(private cfg: ConnectionConfig, private password?: string) {}

  private options(): mysql.ConnectionOptions {
    return {
      host: this.cfg.host || 'localhost',
      port: this.cfg.port || 3306,
      user: this.cfg.user,
      password: this.password,
      database: this.cfg.database || undefined,
      ssl: this.cfg.ssl ? { rejectUnauthorized: false } : undefined,
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
      connectTimeout: 10000,
    };
  }

  async connect() {
    this.pool = mysql.createPool({ ...this.options(), connectionLimit: 3 });
    const c = await this.pool.getConnection();
    c.release();
  }

  async close() {
    await this.session?.end().catch(() => undefined);
    await this.pool?.end().catch(() => undefined);
    this.session = this.pool = undefined;
  }

  private async q<T = mysql.RowDataPacket[]>(sql: string, params: unknown[] = []): Promise<T> {
    const [rows] = await this.pool!.query(sql, params);
    return rows as T;
  }

  async children(parent?: NodeData): Promise<NodeData[]> {
    if (!parent) {
      const rows = await this.q('SHOW DATABASES');
      let names = rows.map((r) => String(Object.values(r)[0]));
      // com banco padrão definido, mostra apenas ele
      if (this.cfg.database) names = names.filter((n) => n === this.cfg.database);
      names.sort((a, b) => Number(SYSTEM_DBS.has(a)) - Number(SYSTEM_DBS.has(b)) || a.localeCompare(b));
      return names.map((db) => ({
        kind: 'database',
        label: db,
        description: db === this.cfg.database ? 'padrão' : SYSTEM_DBS.has(db) ? 'sistema' : undefined,
        path: { database: db },
        expandable: true,
        icon: 'database',
      }));
    }
    if (parent.kind === 'database') {
      const rows = await this.q(
        `SELECT TABLE_NAME AS name, TABLE_TYPE AS type, TABLE_ROWS AS approx, TABLE_COMMENT AS comment
           FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_TYPE, TABLE_NAME`,
        [parent.path.database],
      );
      return rows.map((r) => {
        const isView = String(r.type).includes('VIEW');
        return {
          kind: isView ? 'view' : 'table',
          label: String(r.name),
          description: isView ? 'view' : r.approx != null ? `~${r.approx} linhas` : undefined,
          tooltip: r.comment ? String(r.comment) : undefined,
          path: { ...parent.path, table: String(r.name) },
          expandable: true,
          openable: true,
          icon: isView ? 'eye' : 'table',
        } as NodeData;
      });
    }
    if (parent.kind === 'table' || parent.kind === 'view') {
      const rows = await this.q(
        `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_KEY AS ckey,
                COLUMN_DEFAULT AS def, EXTRA AS extra, COLUMN_COMMENT AS comment
           FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
        [parent.path.database, parent.path.table],
      );
      return rows.map((r) => ({
        kind: 'column',
        label: String(r.name),
        description: `${r.type}${r.nullable === 'NO' ? ' not null' : ''}${r.extra ? ' ' + r.extra : ''}`,
        tooltip: [r.def != null ? `default: ${r.def}` : '', r.comment ? String(r.comment) : ''].filter(Boolean).join('\n') || undefined,
        path: { ...parent.path, column: String(r.name) },
        expandable: false,
        icon: r.ckey === 'PRI' ? 'key' : r.ckey === 'MUL' || r.ckey === 'UNI' ? 'list-ordered' : 'symbol-field',
      }));
    }
    return [];
  }

  openQuery(node: NodeData, limit: number) {
    return `SELECT * FROM ${id(node.path.database)}.${id(node.path.table)} LIMIT ${limit};`;
  }

  databaseOf(node: NodeData) {
    return node.path.database;
  }

  async schemaInfo(database?: string) {
    const db = database || this.cfg.database;
    if (!db) return [];
    const rows = await this.q(
      'SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION',
      [db],
    );
    const map = new Map<string, string[]>();
    for (const r of rows) {
      const t = String(r.t);
      if (!map.has(t)) map.set(t, []);
      map.get(t)!.push(String(r.c));
    }
    return [...map].map(([name, columns]) => ({ name, columns }));
  }

  private async getSession(): Promise<mysql.Connection> {
    if (!this.session) {
      this.session = await mysql.createConnection(this.options());
      this.sessionDb = this.cfg.database || undefined;
      this.session.on('error', () => (this.session = undefined));
    }
    return this.session;
  }

  async execute(text: string, ctx: ExecContext): Promise<QueryResult[]> {
    const results: QueryResult[] = [];
    let conn: mysql.Connection;
    try {
      conn = await this.getSession();
      if (ctx.database && ctx.database !== this.sessionDb) {
        await conn.query(`USE ${id(ctx.database)}`);
        this.sessionDb = ctx.database;
      }
    } catch (e) {
      return [errorResult('Conexão', e)];
    }
    for (const st of splitSql(text)) {
      const t = Date.now();
      try {
        const [res, fields] = await conn.query({ sql: st.text, rowsAsArray: true });
        const ms = Date.now() - t;
        if (/^\s*use\s+/i.test(st.text)) this.sessionDb = st.text.replace(/^\s*use\s+/i, '').replace(/[`;\s]/g, '');
        if (Array.isArray(res) && Array.isArray(fields) && fields.length && !Array.isArray(fields[0])) {
          const all = res as unknown[][];
          const rows = all.slice(0, ctx.maxRows).map((r) => r.map(toCell));
          results.push({
            title: shortTitle(st.text),
            columns: (fields as mysql.FieldPacket[]).map((f) => f.name),
            rows,
            durationMs: ms,
            truncated: all.length > ctx.maxRows,
          });
        } else if (Array.isArray(res)) {
          // CALL de procedure: vários conjuntos de resultados
          const sets = res as unknown[];
          const fieldSets = (fields || []) as unknown as mysql.FieldPacket[][];
          sets.forEach((set, i) => {
            if (Array.isArray(set) && Array.isArray(fieldSets[i])) {
              results.push({
                title: `${shortTitle(st.text)} #${i + 1}`,
                columns: fieldSets[i].map((f) => f.name),
                rows: (set as unknown[][]).slice(0, ctx.maxRows).map((r) => r.map(toCell)),
                durationMs: ms,
              });
            }
          });
          if (!results.length) results.push({ title: shortTitle(st.text), columns: [], rows: [], message: 'OK', durationMs: ms });
        } else {
          const h = res as mysql.ResultSetHeader;
          results.push({
            title: shortTitle(st.text),
            columns: [],
            rows: [],
            affectedRows: h.affectedRows,
            message: `${h.affectedRows} linha(s) afetada(s)${h.insertId ? `, insertId ${h.insertId}` : ''}${h.info ? ` — ${h.info}` : ''}`,
            durationMs: ms,
          });
        }
      } catch (e) {
        results.push(errorResult(shortTitle(st.text), e, Date.now() - t));
        break;
      }
    }
    return results;
  }
}

function id(name: string) {
  return '`' + name.replace(/`/g, '``') + '`';
}
