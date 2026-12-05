// Teste de fumaça dos drivers, fora do VS Code:
//   node dist/smoke.js                      → SQLite + funções utilitárias (sem servidor)
//   MYSQL=root:senha@localhost:3306 node dist/smoke.js
//   PG=postgres:senha@localhost:5432 MSSQL=sa:Senha@localhost:1433
//   MONGO=mongodb://localhost:27017 REDIS=localhost:6379 node dist/smoke.js
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createDriver } from '../src/drivers';
import { blockAt, splitSql, statementAt } from '../src/drivers/util';
import { tokenize } from '../src/drivers/redis';
import { detectConnections, parseEnv } from '../src/envDetect';
import { ConnectionConfig, Driver } from '../src/types';

const assetsDir = __dirname;
const ctx = { maxRows: 1000 };
let failures = 0;

async function step(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (e) {
    failures++;
    console.log(`  FAIL ${name}\n       ${(e as Error).stack ?? e}`);
  }
}

function hostPort(spec: string) {
  const m = /^(?:([^:@]+)(?::([^@]*))?@)?([^:]+)(?::(\d+))?$/.exec(spec)!;
  return { user: m[1], password: m[2], host: m[3], port: m[4] ? Number(m[4]) : undefined };
}

/** Roda o mesmo roteiro SQL em qualquer driver relacional. */
async function sqlSuite(label: string, d: Driver, create: string, database?: string) {
  await step(`${label}: conectar`, () => d.connect());
  await step(`${label}: DDL + DML + SELECT`, async () => {
    const res = await d.execute(
      `DROP TABLE IF EXISTS dbm_smoke; ${create}; INSERT INTO dbm_smoke (id, name) VALUES (1, 'a;b'), (2, NULL); SELECT id, name FROM dbm_smoke ORDER BY id;`,
      { ...ctx, database },
    );
    const err = res.find((r) => r.error);
    assert.ok(!err, err?.error);
    const sel = res[res.length - 1];
    assert.deepStrictEqual(sel.columns, ['id', 'name']);
    assert.strictEqual(sel.rows.length, 2);
    assert.strictEqual(String(sel.rows[0][1]), 'a;b');
    assert.strictEqual(sel.rows[1][1], null);
  });
  await step(`${label}: árvore raiz`, async () => {
    const roots = await d.children();
    assert.ok(roots.length > 0, 'raiz vazia');
  });
  await step(`${label}: erro vira resultado`, async () => {
    const res = await d.execute('SELECT * FROM tabela_que_nao_existe_xyz', { ...ctx, database });
    assert.ok(res[0].error);
  });
  await step(`${label}: autocomplete`, async () => {
    const info = (await d.schemaInfo?.(database)) ?? [];
    assert.ok(info.some((t) => t.name.endsWith('dbm_smoke') && t.columns.includes('name')), 'dbm_smoke não aparece');
  });
  await d.execute('DROP TABLE dbm_smoke', { ...ctx, database }).catch(() => undefined);
  await d.close();
}

async function main() {
  console.log('Utilitários');
  await step('splitSql respeita strings, comentários e $$', () => {
    const s = splitSql("select ';' as a; -- x;y\nselect 2; create function f() returns int as $$ begin; return 1; end $$ language plpgsql;");
    assert.strictEqual(s.length, 3);
    assert.strictEqual(s[0].text, "select ';' as a");
  });
  await step('statementAt acha a instrução sob o cursor', () => {
    const text = 'select 1;\n\nselect 2;\nselect 3';
    assert.strictEqual(statementAt(text, text.indexOf('2'))!.text, 'select 2');
    assert.strictEqual(statementAt(text, text.length)!.text, 'select 3');
    assert.strictEqual(statementAt(text, 9)!.text, 'select 1');
  });
  await step('blockAt (Mongo) usa linhas em branco', () => {
    const text = 'db.a.find()\n\ndb.b.find({\n  x: 1\n})\n';
    assert.strictEqual(blockAt(text, text.indexOf('x'))!.text, 'db.b.find({\n  x: 1\n})');
  });
  await step('tokenize (Redis) respeita aspas', () => {
    assert.deepStrictEqual(tokenize('SET "minha chave" \'valor x\' EX 10'), ['SET', 'minha chave', 'valor x', 'EX', '10']);
  });
  await step('detecção de .env (Laravel + URLs)', () => {
    const env = parseEnv('DB_CONNECTION=pgsql\nDB_HOST=db\nDB_PORT=5432\nDB_DATABASE=app\nDB_USERNAME=u\nDB_PASSWORD="p#1"\nREDIS_HOST=cache\nREDIS_PASSWORD=null\nMONGODB_URI=mongodb://adm:s3nh%40@m:27017/loja\n');
    const found = detectConnections(env, '.env', 'proj');
    const pg = found.find((d) => d.type === 'postgres')!;
    assert.strictEqual(pg.password, 'p#1');
    assert.strictEqual(found.find((d) => d.type === 'redis')!.password, undefined);
    const mongo = found.find((d) => d.type === 'mongodb')!;
    assert.strictEqual(mongo.password, 's3nh@');
    assert.ok(mongo.url!.includes('<password>') && !mongo.url!.includes('s3nh'));
  });

  console.log('SQLite');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dbm-'));
  const sqliteCfg: ConnectionConfig = { id: 's', name: 's', type: 'sqlite', file: 'teste.db' };
  await sqlSuite('sqlite', createDriver(sqliteCfg, undefined, { assetsDir, baseDir: tmp }), 'CREATE TABLE dbm_smoke (id INTEGER PRIMARY KEY, name TEXT)');
  await step('sqlite: gravou no arquivo e relê', async () => {
    const d = createDriver(sqliteCfg, undefined, { assetsDir, baseDir: tmp });
    await d.connect();
    await d.execute('CREATE TABLE persist (x INT); INSERT INTO persist VALUES (42);', ctx);
    await d.close();
    const d2 = createDriver(sqliteCfg, undefined, { assetsDir, baseDir: tmp });
    await d2.connect();
    const [r] = await d2.execute('SELECT x FROM persist', ctx);
    assert.strictEqual(r.rows[0][0], 42);
    const cols = await d2.children({ kind: 'table', label: 'persist', path: { table: 'persist' }, expandable: true });
    assert.strictEqual(cols[0].label, 'x');
    await d2.close();
  });

  if (process.env.MYSQL) {
    console.log('MySQL');
    const hp = hostPort(process.env.MYSQL);
    const d = createDriver({ id: 'm', name: 'm', type: 'mysql', ...hp, database: process.env.MYSQL_DB || 'test' }, hp.password, { assetsDir });
    await sqlSuite('mysql', d, 'CREATE TABLE dbm_smoke (id INT PRIMARY KEY, name VARCHAR(20))', process.env.MYSQL_DB || 'test');
  }
  if (process.env.PG) {
    console.log('PostgreSQL');
    const hp = hostPort(process.env.PG);
    const d = createDriver({ id: 'p', name: 'p', type: 'postgres', ...hp, database: process.env.PG_DB }, hp.password, { assetsDir });
    await sqlSuite('postgres', d, 'CREATE TABLE dbm_smoke (id INT PRIMARY KEY, name TEXT)');
  }
  if (process.env.MSSQL) {
    console.log('SQL Server');
    const hp = hostPort(process.env.MSSQL);
    const d = createDriver({ id: 'q', name: 'q', type: 'mssql', ...hp, database: 'tempdb' }, hp.password, { assetsDir });
    await sqlSuite('mssql', d, 'CREATE TABLE dbm_smoke (id INT PRIMARY KEY, name NVARCHAR(20))', 'tempdb');
  }
  if (process.env.MONGO) {
    console.log('MongoDB');
    const d = createDriver({ id: 'g', name: 'g', type: 'mongodb', url: process.env.MONGO, database: 'dbm_smoke' }, undefined, { assetsDir });
    await step('mongo: conectar', () => d.connect());
    await step('mongo: shell-like', async () => {
      await d.execute('db.pessoas.deleteMany({})', ctx);
      const ins = await d.execute('db.pessoas.insertMany([{ nome: "Ana", idade: 30 }, { nome: "Bia", idade: 20, tags: ["x"] }])', ctx);
      assert.ok(!ins[0].error, ins[0].error);
      const [r] = await d.execute('db.pessoas.find({ idade: { $gt: 10 } }).sort({ idade: 1 })', ctx);
      assert.ok(!r.error, r.error);
      assert.ok(r.columns.includes('nome') && r.columns.includes('tags'));
      assert.strictEqual(r.rows.length, 2);
      const [c] = await d.execute('db.getCollection("pessoas").countDocuments()', ctx);
      assert.strictEqual(c.rows[0][0], 2);
      const [s] = await d.execute('const n = await db.pessoas.countDocuments();\nreturn { total: n };', ctx);
      assert.strictEqual(s.rows[0][0], 2);
    });
    await step('mongo: árvore', async () => {
      const dbs = await d.children();
      const db = dbs.find((x) => x.label === 'dbm_smoke')!;
      const cols = await d.children(db);
      assert.ok(cols.some((c) => c.label === 'pessoas'));
    });
    await d.execute('db.dropDatabase()', ctx);
    await d.close();
  }
  if (process.env.REDIS) {
    console.log('Redis');
    const hp = hostPort(process.env.REDIS);
    const d = createDriver({ id: 'r', name: 'r', type: 'redis', ...hp, database: '15' }, hp.password, { assetsDir });
    await step('redis: conectar', () => d.connect());
    await step('redis: comandos', async () => {
      const res = await d.execute('SET "dbm:a b" 1\nHSET dbm:h f1 v1 f2 v2\nHGETALL dbm:h\nGET "dbm:a b"', { ...ctx, database: '15' });
      assert.ok(!res.some((r) => r.error), res.find((r) => r.error)?.error);
      assert.deepStrictEqual(res[2].columns, ['campo', 'valor']);
      assert.strictEqual(res[2].rows.length, 2);
      assert.strictEqual(res[3].rows[0][0], '1');
    });
    await step('redis: árvore', async () => {
      const dbs = await d.children();
      const db15 = dbs.find((x) => x.label === 'db15')!;
      const keys = await d.children(db15);
      const h = keys.find((k) => k.label === 'dbm:h')!;
      assert.strictEqual(h.path.type, 'hash');
      assert.strictEqual(d.openQuery(h, 10), 'HGETALL dbm:h');
    });
    await d.execute('DEL "dbm:a b" dbm:h', { ...ctx, database: '15' });
    await d.close();
  }

  console.log(failures ? `\n${failures} falha(s)` : '\nTudo certo.');
  process.exit(failures ? 1 : 0);
}

main();
