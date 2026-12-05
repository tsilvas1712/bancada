import { Client, ClientConfig, Pool, types as pgTypes } from 'pg';
import { ConnectionConfig, Driver, ExecContext, NodeData, QueryResult } from '../types';
import { errorResult, fillPassword, shortTitle, splitSql, toCell } from './util';

// Datas e horas como texto, do jeito que o banco devolve (sem conversão de fuso).
const RAW_TEXT_OIDS = new Set([1082, 1083, 1114, 1184, 1266]);
const typeParsers = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
    RAW_TEXT_OIDS.has(oid) ? (v: string) => v : pgTypes.getTypeParser(oid, format as 'text')) as typeof pgTypes.getTypeParser,
};

export class PostgresDriver implements Driver {
  readonly language = 'sql' as const;
  private pool?: Pool;
  private session?: Client;

  constructor(private cfg: ConnectionConfig, private password?: string) {}

  private options(): ClientConfig {
    if (this.cfg.url) {
      return { connectionString: fillPassword(this.cfg.url, this.password), types: typeParsers, connectionTimeoutMillis: 10000 };
    }
    return {
      host: this.cfg.host || 'localhost',
      port: this.cfg.port || 5432,
      user: this.cfg.user,
      password: this.password,
      database: this.cfg.database || 'postgres',
      ssl: this.cfg.ssl ? { rejectUnauthorized: false } : undefined,
      types: typeParsers,
      connectionTimeoutMillis: 10000,
      application_name: 'vscode-bancada',
    };
  }

  async connect() {
    this.pool = new Pool({ ...this.options(), max: 3 });
    this.pool.on('error', () => undefined);
    const c = await this.pool.connect();
    c.release();
  }

  async close() {
    await this.session?.end().catch(() => undefined);
    await this.pool?.end().catch(() => undefined);
    this.session = this.pool = undefined;
  }

  private async q(sql: string, params: unknown[] = []) {
    return (await this.pool!.query(sql, params)).rows;
  }

  async children(parent?: NodeData): Promise<NodeData[]> {
    if (!parent) {
      const rows = await this.q(
        `SELECT nspname AS name FROM pg_namespace
          WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'
          ORDER BY nspname = 'public' DESC, nspname`,
      );
      return rows.map((r) => ({
        kind: 'schema',
        label: r.name,
        path: { schema: r.name },
        expandable: true,
        icon: 'symbol-namespace',
      }));
    }
    if (parent.kind === 'schema') {
      const rows = await this.q(
        `SELECT c.relname AS name, c.relkind AS kind, c.reltuples::bigint AS approx, obj_description(c.oid) AS comment
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m','f')
          ORDER BY c.relkind IN ('v','m'), c.relname`,
        [parent.path.schema],
      );
      return rows.map((r) => {
        const isView = r.kind === 'v' || r.kind === 'm';
        return {
          kind: isView ? 'view' : 'table',
          label: r.name,
          description: isView ? (r.kind === 'm' ? 'materialized view' : 'view') : Number(r.approx) >= 0 ? `~${r.approx} linhas` : undefined,
          tooltip: r.comment || undefined,
          path: { ...parent.path, table: r.name },
          expandable: true,
          openable: true,
          icon: isView ? 'eye' : 'table',
        } as NodeData;
      });
    }
    if (parent.kind === 'table' || parent.kind === 'view') {
      const rows = await this.q(
        `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS notnull,
                pg_get_expr(d.adbin, d.adrelid) AS def,
                EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = a.attrelid AND i.indisprimary AND a.attnum = ANY(i.indkey)) AS pk
           FROM pg_attribute a
           LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
          WHERE a.attrelid = (quote_ident($1) || '.' || quote_ident($2))::regclass AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY a.attnum`,
        [parent.path.schema, parent.path.table],
      );
      return rows.map((r) => ({
        kind: 'column',
        label: r.name,
        description: `${r.type}${r.notnull ? ' not null' : ''}`,
        tooltip: r.def ? `default: ${r.def}` : undefined,
        path: { ...parent.path, column: r.name },
        expandable: false,
        icon: r.pk ? 'key' : 'symbol-field',
      }));
    }
    return [];
  }

  openQuery(node: NodeData, limit: number) {
    return `SELECT * FROM ${id(node.path.schema)}.${id(node.path.table)} LIMIT ${limit};`;
  }

  async schemaInfo() {
    const rows = await this.q(
      `SELECT table_schema AS s, table_name AS t, column_name AS c FROM information_schema.columns
        WHERE table_schema NOT IN ('pg_catalog','information_schema') ORDER BY table_schema, table_name, ordinal_position`,
    );
    const map = new Map<string, string[]>();
    for (const r of rows) {
      const name = r.s === 'public' ? r.t : `${r.s}.${r.t}`;
      if (!map.has(name)) map.set(name, []);
      map.get(name)!.push(r.c);
    }
    return [...map].map(([name, columns]) => ({ name, columns }));
  }

  private async getSession() {
    if (!this.session) {
      const c = new Client(this.options());
      c.on('error', () => (this.session = undefined));
      await c.connect();
      this.session = c;
    }
    return this.session;
  }

  async execute(text: string, ctx: ExecContext): Promise<QueryResult[]> {
    const results: QueryResult[] = [];
    let client: Client;
    try {
      client = await this.getSession();
    } catch (e) {
      return [errorResult('Conexão', e)];
    }
    for (const st of splitSql(text)) {
      const t = Date.now();
      try {
        const res = await client.query({ text: st.text, rowMode: 'array' });
        const ms = Date.now() - t;
        if (res.fields && res.fields.length) {
          const all = res.rows as unknown[][];
          results.push({
            title: shortTitle(st.text),
            columns: res.fields.map((f) => f.name),
            rows: all.slice(0, ctx.maxRows).map((r) => r.map(toCell)),
            durationMs: ms,
            truncated: all.length > ctx.maxRows,
          });
        } else {
          results.push({
            title: shortTitle(st.text),
            columns: [],
            rows: [],
            affectedRows: res.rowCount ?? undefined,
            message: `${res.command ?? 'OK'}${res.rowCount != null ? ` — ${res.rowCount} linha(s) afetada(s)` : ''}`,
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
  return '"' + name.replace(/"/g, '""') + '"';
}
