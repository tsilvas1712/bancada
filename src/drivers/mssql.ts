import * as sql from 'mssql';
import { ConnectionConfig, Driver, ExecContext, NodeData, QueryResult } from '../types';
import { errorResult, rowsFromObjects, shortTitle, toCell } from './util';

export class MssqlDriver implements Driver {
  readonly language = 'sql' as const;
  private pool?: sql.ConnectionPool;

  constructor(private cfg: ConnectionConfig, private password?: string) {}

  async connect() {
    this.pool = new sql.ConnectionPool({
      server: this.cfg.host || 'localhost',
      port: this.cfg.port || 1433,
      user: this.cfg.user,
      password: this.password,
      database: this.cfg.database || undefined,
      connectionTimeout: 10000,
      requestTimeout: 0,
      pool: { max: 3 },
      options: { encrypt: !!this.cfg.ssl, trustServerCertificate: true, useUTC: false },
    });
    await this.pool.connect();
  }

  async close() {
    await this.pool?.close().catch(() => undefined);
    this.pool = undefined;
  }

  private async q(text: string, params: Record<string, string> = {}) {
    const req = this.pool!.request();
    for (const [k, v] of Object.entries(params)) req.input(k, sql.NVarChar, v);
    return (await req.query(text)).recordset as Record<string, unknown>[];
  }

  async children(parent?: NodeData): Promise<NodeData[]> {
    if (!parent) {
      let rows = await this.q('SELECT name FROM sys.databases WHERE HAS_DBACCESS(name) = 1 ORDER BY database_id <= 4, name');
      // com banco padrão definido, mostra apenas ele
      if (this.cfg.database) rows = rows.filter((r) => r.name === this.cfg.database);
      return rows.map((r) => ({
        kind: 'database',
        label: String(r.name),
        description: r.name === this.cfg.database ? 'padrão' : undefined,
        path: { database: String(r.name) },
        expandable: true,
        icon: 'database',
      }));
    }
    if (parent.kind === 'database') {
      const db = br(parent.path.database);
      const rows = await this.q(
        `SELECT TABLE_SCHEMA AS s, TABLE_NAME AS t, TABLE_TYPE AS k FROM ${db}.INFORMATION_SCHEMA.TABLES ORDER BY TABLE_TYPE, TABLE_SCHEMA, TABLE_NAME`,
      );
      return rows.map((r) => {
        const isView = String(r.k).includes('VIEW');
        const s = String(r.s);
        const t = String(r.t);
        return {
          kind: isView ? 'view' : 'table',
          label: s === 'dbo' ? t : `${s}.${t}`,
          description: isView ? 'view' : undefined,
          path: { ...parent.path, schema: s, table: t },
          expandable: true,
          openable: true,
          icon: isView ? 'eye' : 'table',
        } as NodeData;
      });
    }
    if (parent.kind === 'table' || parent.kind === 'view') {
      const db = br(parent.path.database);
      const rows = await this.q(
        `SELECT c.COLUMN_NAME AS name, c.DATA_TYPE AS type, c.CHARACTER_MAXIMUM_LENGTH AS len, c.IS_NULLABLE AS nullable,
                CASE WHEN k.COLUMN_NAME IS NULL THEN 0 ELSE 1 END AS pk
           FROM ${db}.INFORMATION_SCHEMA.COLUMNS c
           LEFT JOIN (
             SELECT ku.TABLE_SCHEMA, ku.TABLE_NAME, ku.COLUMN_NAME
               FROM ${db}.INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
               JOIN ${db}.INFORMATION_SCHEMA.KEY_COLUMN_USAGE ku ON ku.CONSTRAINT_NAME = tc.CONSTRAINT_NAME AND ku.TABLE_SCHEMA = tc.TABLE_SCHEMA
              WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
           ) k ON k.TABLE_SCHEMA = c.TABLE_SCHEMA AND k.TABLE_NAME = c.TABLE_NAME AND k.COLUMN_NAME = c.COLUMN_NAME
          WHERE c.TABLE_SCHEMA = @s AND c.TABLE_NAME = @t ORDER BY c.ORDINAL_POSITION`,
        { s: parent.path.schema, t: parent.path.table },
      );
      return rows.map((r) => ({
        kind: 'column',
        label: String(r.name),
        description: `${r.type}${r.len ? `(${r.len === -1 ? 'max' : r.len})` : ''}${r.nullable === 'NO' ? ' not null' : ''}`,
        path: { ...parent.path, column: String(r.name) },
        expandable: false,
        icon: r.pk ? 'key' : 'symbol-field',
      }));
    }
    return [];
  }

  openQuery(node: NodeData, limit: number) {
    return `SELECT TOP ${limit} * FROM ${br(node.path.database)}.${br(node.path.schema)}.${br(node.path.table)};`;
  }

  databaseOf(node: NodeData) {
    return node.path.database;
  }

  async schemaInfo(database?: string) {
    const db = database || this.cfg.database;
    if (!db) return [];
    const rows = await this.q(
      `SELECT TABLE_SCHEMA AS s, TABLE_NAME AS t, COLUMN_NAME AS c FROM ${br(db)}.INFORMATION_SCHEMA.COLUMNS ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
    );
    const map = new Map<string, string[]>();
    for (const r of rows) {
      const name = r.s === 'dbo' ? String(r.t) : `${r.s}.${r.t}`;
      if (!map.has(name)) map.set(name, []);
      map.get(name)!.push(String(r.c));
    }
    return [...map].map(([name, columns]) => ({ name, columns }));
  }

  async execute(text: string, ctx: ExecContext): Promise<QueryResult[]> {
    // SQL Server executa o lote inteiro de uma vez; separamos lotes por "GO" como no SSMS.
    const batches = text.split(/^\s*GO\s*;?\s*$/im).filter((b) => b.trim());
    const results: QueryResult[] = [];
    for (const batch of batches) {
      const t = Date.now();
      try {
        const req = this.pool!.request();
        const prefix = ctx.database ? `USE ${br(ctx.database)};\n` : '';
        const res = await req.query(prefix + batch);
        const ms = Date.now() - t;
        const sets = (res.recordsets as unknown as sql.IRecordSet<Record<string, unknown>>[]) || [];
        sets.forEach((rs, i) => {
          const page = rs.slice(0, ctx.maxRows);
          const colMeta = rs.columns ? Object.values(rs.columns).sort((a, b) => a.index - b.index).map((c) => c.name) : [];
          const columns = colMeta.length ? colMeta : rowsFromObjects(page).columns;
          results.push({
            title: shortTitle(batch) + (sets.length > 1 ? ` #${i + 1}` : ''),
            columns,
            rows: page.map((r) => columns.map((c) => toCell(r[c]))),
            durationMs: ms,
            truncated: rs.length > ctx.maxRows,
          });
        });
        if (!sets.length) {
          const affected = (res.rowsAffected || []).reduce((a, b) => a + b, 0);
          results.push({ title: shortTitle(batch), columns: [], rows: [], affectedRows: affected, message: `${affected} linha(s) afetada(s)`, durationMs: ms });
        }
      } catch (e) {
        results.push(errorResult(shortTitle(batch), e, Date.now() - t));
        break;
      }
    }
    return results;
  }
}

function br(name: string) {
  return '[' + name.replace(/]/g, ']]') + ']';
}
