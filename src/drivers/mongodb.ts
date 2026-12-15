import { Db, Decimal128, Long, MongoClient, ObjectId, Timestamp, UUID } from 'mongodb';
import { CellValue, ConnectionConfig, Driver, ExecContext, NodeData, QueryResult } from '../types';
import { errorResult, fillPassword, rowsFromObjects, shortTitle, stringifyValue, toCell } from './util';

/**
 * MongoDB. O console aceita a sintaxe do shell para as operações comuns:
 *   db.users.find({ age: { $gt: 18 } }).sort({ name: 1 }).limit(10)
 *   db.getCollection('users').aggregate([...])
 *   db.orders.insertOne({ total: 10 })
 * O código roda como JavaScript (async) com `db` apontando para o banco do console.
 */
export class MongoDriver implements Driver {
  readonly language = 'javascript' as const;
  private client?: MongoClient;

  constructor(private cfg: ConnectionConfig, private password?: string) {}

  private url(): string {
    if (this.cfg.url) return fillPassword(this.cfg.url, this.password);
    const auth = this.cfg.user ? `${encodeURIComponent(this.cfg.user)}:${encodeURIComponent(this.password || '')}@` : '';
    const params = this.cfg.ssl ? '?tls=true' : '';
    return `mongodb://${auth}${this.cfg.host || 'localhost'}:${this.cfg.port || 27017}/${params}`;
  }

  async connect() {
    this.client = new MongoClient(this.url(), { serverSelectionTimeoutMS: 10000, appName: 'vscode-bancada' });
    await this.client.connect();
    await this.client.db('admin').command({ ping: 1 });
  }

  async close() {
    await this.client?.close().catch(() => undefined);
    this.client = undefined;
  }

  private defaultDb(): string {
    if (this.cfg.database) return this.cfg.database;
    const fromUrl = this.cfg.url && /^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/.exec(this.cfg.url)?.[1];
    return fromUrl || 'test';
  }

  async children(parent?: NodeData): Promise<NodeData[]> {
    const client = this.client!;
    if (!parent) {
      let names: { name: string; sizeOnDisk?: number }[];
      try {
        names = (await client.db('admin').admin().listDatabases({ nameOnly: false })).databases;
      } catch {
        // usuário sem permissão de listar: mostra só o banco configurado
        names = [{ name: this.defaultDb() }];
      }
      // com banco padrão definido, mostra apenas ele
      if (this.cfg.database) names = [names.find((d) => d.name === this.cfg.database) ?? { name: this.cfg.database }];
      return names.map((d) => ({
        kind: 'database',
        label: d.name,
        description: d.sizeOnDisk != null ? formatBytes(d.sizeOnDisk) : undefined,
        path: { database: d.name },
        expandable: true,
        icon: 'database',
      }));
    }
    if (parent.kind === 'database') {
      const cols = await client.db(parent.path.database).listCollections({}, { nameOnly: false }).toArray();
      cols.sort((a, b) => a.name.localeCompare(b.name));
      return cols.map((c) => {
        const isView = c.type === 'view';
        return {
          kind: isView ? 'view' : 'collection',
          label: c.name,
          description: isView ? 'view' : c.type === 'timeseries' ? 'timeseries' : undefined,
          path: { ...parent.path, collection: c.name },
          expandable: !isView,
          openable: true,
          icon: isView ? 'eye' : 'files',
        } as NodeData;
      });
    }
    if (parent.kind === 'collection') {
      const coll = client.db(parent.path.database).collection(parent.path.collection);
      const [indexes, count] = await Promise.all([coll.indexes(), coll.estimatedDocumentCount().catch(() => undefined)]);
      const nodes: NodeData[] = [];
      if (count != null) nodes.push({ kind: 'info', label: `~${count} documentos`, path: parent.path, expandable: false, icon: 'info' });
      for (const ix of indexes) {
        nodes.push({
          kind: 'index',
          label: String(ix.name),
          description: stringifyValue(ix.key) + (ix.unique ? ' unique' : ''),
          path: { ...parent.path, index: String(ix.name) },
          expandable: false,
          icon: 'list-ordered',
        });
      }
      return nodes;
    }
    return [];
  }

  openQuery(node: NodeData, limit: number) {
    return `db.getCollection(${JSON.stringify(node.path.collection)}).find({}).limit(${limit})`;
  }

  databaseOf(node: NodeData) {
    return node.path.database;
  }

  private dbProxy(db: Db): unknown {
    const client = this.client!;
    const helpers: Record<string, unknown> = {
      getCollection: (name: string) => db.collection(name),
      getSiblingDB: (name: string) => this.dbProxy(client.db(name)),
      getCollectionNames: async () => (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name),
      runCommand: (cmd: Record<string, unknown>) => db.command(cmd),
      getName: () => db.databaseName,
    };
    return new Proxy(db, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && prop in helpers) return helpers[prop];
        if (prop in target) {
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        }
        // db.users → coleção "users"
        if (typeof prop === 'string' && prop !== 'then') return target.collection(prop);
        return undefined;
      },
    });
  }

  async execute(text: string, ctx: ExecContext): Promise<QueryResult[]> {
    const t = Date.now();
    const title = shortTitle(text);
    try {
      const db = this.dbProxy(this.client!.db(ctx.database || this.defaultDb()));
      const globals = {
        db,
        ObjectId: (v?: string) => new ObjectId(v),
        ISODate: (v?: string) => (v ? new Date(v) : new Date()),
        NumberLong: (v: number | string) => Long.fromValue(v as number),
        NumberDecimal: (v: string) => Decimal128.fromString(String(v)),
        UUID: (v?: string) => new UUID(v),
        Timestamp,
      };
      const names = Object.keys(globals);
      const values = Object.values(globals);
      const code = text.trim().replace(/;\s*$/, '');
      let fn: (...a: unknown[]) => Promise<unknown>;
      try {
        // Expressão única: devolve o valor dela.
        fn = new Function(...names, `"use strict"; return (async () => (${code}\n))();`) as typeof fn;
      } catch {
        // Script com várias instruções: use `return` para mostrar um resultado.
        fn = new Function(...names, `"use strict"; return (async () => {\n${text}\n})();`) as typeof fn;
      }
      let value = await fn(...values);
      const { docs, truncated } = await materialize(value, ctx.maxRows);
      const ms = Date.now() - t;
      if (docs === undefined) return [{ title, columns: [], rows: [], message: 'OK (sem retorno)', durationMs: ms }];
      return [{ title, ...docsToGrid(docs), durationMs: ms, truncated }];
    } catch (e) {
      return [errorResult(title, e, Date.now() - t)];
    }
  }
}

/** Converte cursores e valores em lista de documentos. */
async function materialize(value: unknown, max: number): Promise<{ docs?: unknown[]; truncated?: boolean }> {
  if (value === undefined) return {};
  const v = value as { toArray?: unknown; next?: unknown; hasNext?: unknown; close?: () => Promise<void> };
  if (v && typeof v === 'object' && typeof v.next === 'function' && typeof v.hasNext === 'function') {
    const cursor = value as AsyncIterable<unknown> & { close(): Promise<void> };
    const docs: unknown[] = [];
    let truncated = false;
    for await (const d of cursor) {
      if (docs.length >= max) {
        truncated = true;
        break;
      }
      docs.push(d);
    }
    await cursor.close().catch(() => undefined);
    return { docs, truncated };
  }
  if (Array.isArray(value)) return { docs: value.slice(0, max), truncated: value.length > max };
  return { docs: [value] };
}

function docsToGrid(docs: unknown[]): { columns: string[]; rows: CellValue[][] } {
  if (docs.every((d) => d && typeof d === 'object' && !Array.isArray(d) && !(d as { _bsontype?: string })._bsontype && !(d instanceof Date))) {
    return rowsFromObjects(docs as Record<string, unknown>[], mongoCell);
  }
  return { columns: ['valor'], rows: docs.map((d) => [mongoCell(d)]) };
}

function mongoCell(v: unknown): CellValue {
  if (v && typeof v === 'object' && (v as { _bsontype?: string })._bsontype) {
    const t = (v as { _bsontype: string })._bsontype;
    if (t === 'ObjectId') return `ObjectId("${String(v)}")`;
    return String(v);
  }
  return toCell(v);
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do {
    n /= 1024;
    i++;
  } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(1)} ${u[i]}`;
}
