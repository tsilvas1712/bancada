import Redis, { RedisOptions } from 'ioredis';
import { CellValue, ConnectionConfig, Driver, ExecContext, NodeData, QueryResult } from '../types';
import { errorResult, fillPassword, shortTitle, toCell } from './util';

const MAX_KEYS_IN_TREE = 500;

/**
 * Redis. O console aceita um comando por linha, como no redis-cli:
 *   GET user:1
 *   HGETALL "session:abc def"
 *   SCAN 0 MATCH user:* COUNT 100
 */
export class RedisDriver implements Driver {
  readonly language = 'redis' as const;
  /** Conexão do console (mantém o SELECT do usuário). */
  private session?: Redis;
  /** Conexão usada pela árvore. */
  private meta?: Redis;
  private sessionDb = 0;

  constructor(private cfg: ConnectionConfig, private password?: string) {}

  private create(): Redis {
    const common: RedisOptions = {
      lazyConnect: true,
      connectTimeout: 10000,
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
      connectionName: 'vscode-bancada',
    };
    if (this.cfg.url) return new Redis(fillPassword(this.cfg.url, this.password), common);
    return new Redis({
      ...common,
      host: this.cfg.host || 'localhost',
      port: this.cfg.port || 6379,
      username: this.cfg.user || undefined,
      password: this.password || undefined,
      db: Number(this.cfg.database) || 0,
      tls: this.cfg.ssl ? {} : undefined,
    });
  }

  async connect() {
    this.meta = this.create();
    this.meta.on('error', () => undefined);
    await this.meta.connect();
  }

  async close() {
    this.session?.disconnect();
    this.meta?.disconnect();
    this.session = this.meta = undefined;
  }

  async children(parent?: NodeData): Promise<NodeData[]> {
    const r = this.meta!;
    if (!parent) {
      const keyspace = parseKeyspace(String(await r.info('keyspace')));
      let total = 16;
      try {
        const cfg = (await r.config('GET', 'databases')) as string[];
        if (cfg?.[1]) total = Number(cfg[1]);
      } catch {
        // CONFIG pode estar desabilitado (serviços gerenciados)
        total = Math.max(1, ...[...keyspace.keys()].map((d) => d + 1));
      }
      const nodes: NodeData[] = [];
      for (let i = 0; i < total; i++) {
        const keys = keyspace.get(i) ?? 0;
        if (keys === 0 && i !== Number(this.cfg.database || 0)) continue;
        nodes.push({ kind: 'database', label: `db${i}`, description: `${keys} chave(s)`, path: { database: String(i) }, expandable: true, icon: 'database' });
      }
      return nodes;
    }
    if (parent.kind === 'database') {
      await r.select(Number(parent.path.database));
      const keys: string[] = [];
      let cursor = '0';
      do {
        const [next, batch] = await r.scan(cursor, 'COUNT', 1000);
        cursor = next;
        keys.push(...batch);
      } while (cursor !== '0' && keys.length < MAX_KEYS_IN_TREE);
      const shown = keys.slice(0, MAX_KEYS_IN_TREE).sort();
      const pipe = r.pipeline();
      shown.forEach((k) => pipe.type(k));
      const types = ((await pipe.exec()) || []).map(([, t]) => String(t));
      const nodes: NodeData[] = shown.map((k, i) => ({
        kind: 'key',
        label: k,
        description: types[i],
        path: { ...parent.path, key: k, type: types[i] },
        expandable: false,
        openable: true,
        icon: KEY_ICONS[types[i]] ?? 'key',
      }));
      if (cursor !== '0' || keys.length > MAX_KEYS_IN_TREE) {
        nodes.push({ kind: 'info', label: `Mostrando ${MAX_KEYS_IN_TREE} chaves — use SCAN ... MATCH no console`, path: parent.path, expandable: false, icon: 'info' });
      }
      return nodes;
    }
    return [];
  }

  openQuery(node: NodeData, limit: number) {
    const k = quote(node.path.key);
    switch (node.path.type) {
      case 'hash':
        return `HGETALL ${k}`;
      case 'list':
        return `LRANGE ${k} 0 ${limit - 1}`;
      case 'set':
        return `SSCAN ${k} 0 COUNT ${limit}`;
      case 'zset':
        return `ZRANGE ${k} 0 ${limit - 1} WITHSCORES`;
      case 'stream':
        return `XRANGE ${k} - + COUNT ${limit}`;
      case 'ReJSON-RL':
        return `JSON.GET ${k}`;
      default:
        return `GET ${k}`;
    }
  }

  databaseOf(node: NodeData) {
    return node.path.database;
  }

  async execute(text: string, ctx: ExecContext): Promise<QueryResult[]> {
    try {
      if (!this.session || this.session.status === 'end') {
        this.session = this.create();
        this.session.on('error', () => undefined);
        await this.session.connect();
        this.sessionDb = Number(this.cfg.database) || 0;
      }
      const db = ctx.database !== undefined ? Number(ctx.database) : undefined;
      if (db !== undefined && !isNaN(db) && db !== this.sessionDb) {
        await this.session.select(db);
        this.sessionDb = db;
      }
    } catch (e) {
      this.session = undefined;
      return [errorResult('Conexão', e)];
    }
    const results: QueryResult[] = [];
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !l.startsWith('//'));
    for (const line of lines) {
      const t = Date.now();
      try {
        const [cmd, ...args] = tokenize(line);
        const reply = await this.session.call(cmd, ...args);
        if (cmd.toUpperCase() === 'SELECT') this.sessionDb = Number(args[0]);
        results.push({ title: shortTitle(line), ...formatReply(cmd.toUpperCase(), args, reply, ctx.maxRows), durationMs: Date.now() - t });
      } catch (e) {
        results.push(errorResult(shortTitle(line), e, Date.now() - t));
      }
    }
    return results;
  }
}

const KEY_ICONS: Record<string, string> = {
  string: 'symbol-string',
  hash: 'symbol-object',
  list: 'list-flat',
  set: 'symbol-array',
  zset: 'list-ordered',
  stream: 'pulse',
  'ReJSON-RL': 'json',
};

function parseKeyspace(info: string): Map<number, number> {
  const m = new Map<number, number>();
  for (const line of info.split(/\r?\n/)) {
    const r = /^db(\d+):keys=(\d+)/.exec(line);
    if (r) m.set(Number(r[1]), Number(r[2]));
  }
  return m;
}

/** Divide uma linha de comando respeitando aspas simples e duplas. */
export function tokenize(line: string): string[] {
  const out: string[] = [];
  const re = /"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) {
    if (m[1] !== undefined) out.push(m[1].replace(/\\(.)/g, (_s, c) => ({ n: '\n', t: '\t', r: '\r' })[c as 'n'] ?? c));
    else if (m[2] !== undefined) out.push(m[2].replace(/\\'/g, "'"));
    else out.push(m[3]);
  }
  if (!out.length) throw new Error('Comando vazio');
  return out;
}

function quote(s: string) {
  return /^[^\s"']+$/.test(s) ? s : JSON.stringify(s);
}

function formatReply(cmd: string, args: string[], reply: unknown, max: number): Pick<QueryResult, 'columns' | 'rows' | 'message' | 'truncated'> {
  const cell = (v: unknown): CellValue => (Array.isArray(v) ? JSON.stringify(v) : toCell(v));
  const pairs = (arr: unknown[], a: string, b: string) => {
    const rows: CellValue[][] = [];
    for (let i = 0; i + 1 < arr.length && rows.length < max; i += 2) rows.push([cell(arr[i]), cell(arr[i + 1])]);
    return { columns: [a, b], rows, truncated: arr.length / 2 > max };
  };
  if (reply === null) return { columns: ['valor'], rows: [[null]], message: '(nil)' };
  if (!Array.isArray(reply)) {
    // JSON.GET devolve texto JSON: mostra formatado
    return { columns: ['valor'], rows: [[cell(reply)]] };
  }
  const withScores = args.some((a) => a.toUpperCase() === 'WITHSCORES');
  if (cmd === 'HGETALL' || (cmd === 'CONFIG' && args[0]?.toUpperCase() === 'GET')) return pairs(reply, 'campo', 'valor');
  if (withScores) return pairs(reply, 'membro', 'score');
  if ((cmd === 'SCAN' || cmd === 'SSCAN' || cmd === 'HSCAN' || cmd === 'ZSCAN') && reply.length === 2 && Array.isArray(reply[1])) {
    const items = reply[1] as unknown[];
    const base = cmd === 'HSCAN' ? pairs(items, 'campo', 'valor') : cmd === 'ZSCAN' ? pairs(items, 'membro', 'score') : { columns: ['valor'], rows: items.slice(0, max).map((v) => [cell(v)]) };
    return { ...base, message: `próximo cursor: ${reply[0]}` };
  }
  if (cmd === 'XRANGE' || cmd === 'XREVRANGE') {
    return {
      columns: ['id', 'campos'],
      rows: (reply as [string, string[]][]).slice(0, max).map(([id, fields]) => {
        const o: Record<string, string> = {};
        for (let i = 0; i + 1 < fields.length; i += 2) o[fields[i]] = fields[i + 1];
        return [id, JSON.stringify(o)];
      }),
    };
  }
  return { columns: ['#', 'valor'], rows: reply.slice(0, max).map((v, i) => [i + 1, cell(v)]), truncated: reply.length > max };
}
