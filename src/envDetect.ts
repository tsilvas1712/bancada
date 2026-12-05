import { DbType, StoredConnection } from './types';

export type Detected = Partial<StoredConnection> & { type: DbType; name: string; password?: string; source: string };

/** Lê um .env simples (KEY=valor, aspas opcionais, comentários #). */
export function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([\w.]+)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    env[m[1]] = v;
  }
  // ${VAR} simples
  for (const k of Object.keys(env)) env[k] = env[k].replace(/\$\{(\w+)\}/g, (_s, n) => env[n] ?? '');
  return env;
}

const LARAVEL: Record<string, DbType> = { mysql: 'mysql', mariadb: 'mariadb', pgsql: 'postgres', postgres: 'postgres', sqlsrv: 'mssql', sqlite: 'sqlite' };

/** Procura conexões em variáveis comuns (Laravel, Prisma, Rails, Node, Django...). */
export function detectConnections(env: Record<string, string>, source: string, projectName: string): Detected[] {
  const out: Detected[] = [];

  const conn = env.DB_CONNECTION?.toLowerCase();
  if (conn && LARAVEL[conn]) {
    const type = LARAVEL[conn];
    if (type === 'sqlite') {
      out.push({ type, name: `${projectName} (sqlite)`, file: env.DB_DATABASE || 'database/database.sqlite', source });
    } else {
      out.push({
        type,
        name: `${projectName} (${conn})`,
        host: env.DB_HOST || '127.0.0.1',
        port: env.DB_PORT ? Number(env.DB_PORT) : undefined,
        user: env.DB_USERNAME || undefined,
        password: env.DB_PASSWORD || undefined,
        database: env.DB_DATABASE || undefined,
        source,
      });
    }
  }

  for (const key of ['DATABASE_URL', 'DB_URL', 'POSTGRES_URL', 'MYSQL_URL', 'MONGODB_URI', 'MONGO_URI', 'MONGO_URL', 'MONGODB_URL', 'REDIS_URL']) {
    const v = env[key];
    if (v) {
      const d = fromUrl(v, `${projectName} (${key})`, source);
      if (d) out.push(d);
    }
  }

  if (env.REDIS_HOST && !env.REDIS_URL) {
    const pw = env.REDIS_PASSWORD;
    out.push({
      type: 'redis',
      name: `${projectName} (redis)`,
      host: env.REDIS_HOST,
      port: env.REDIS_PORT ? Number(env.REDIS_PORT) : undefined,
      user: env.REDIS_USERNAME || undefined,
      password: pw && pw.toLowerCase() !== 'null' ? pw : undefined,
      database: env.REDIS_DB || undefined,
      source,
    });
  }

  if (!conn && env.POSTGRES_HOST) {
    out.push({
      type: 'postgres',
      name: `${projectName} (postgres)`,
      host: env.POSTGRES_HOST,
      port: env.POSTGRES_PORT ? Number(env.POSTGRES_PORT) : undefined,
      user: env.POSTGRES_USER,
      password: env.POSTGRES_PASSWORD,
      database: env.POSTGRES_DB,
      source,
    });
  }

  // Remove duplicados (mesmo tipo/host/porta/banco)
  const seen = new Set<string>();
  return out.filter((d) => {
    const k = [d.type, d.host, d.port, d.database, d.url, d.file].join('|');
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function fromUrl(raw: string, name: string, source: string): Detected | undefined {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return undefined;
  }
  const proto = u.protocol.replace(':', '');
  const password = u.password ? decodeURIComponent(u.password) : undefined;
  const masked = () => {
    const c = new URL(raw);
    if (c.password) c.password = 'PWPLACEHOLDER';
    return c.toString().replace('PWPLACEHOLDER', '<password>');
  };
  if (proto === 'mongodb' || proto === 'mongodb+srv') return { type: 'mongodb', name, url: masked(), password, source };
  if (proto === 'redis' || proto === 'rediss') return { type: 'redis', name, url: masked(), password, source };
  if (proto === 'postgres' || proto === 'postgresql') return { type: 'postgres', name, url: masked().split('?')[0], password, source };
  if (proto === 'mysql' || proto === 'mariadb' || proto === 'sqlserver') {
    return {
      type: proto === 'sqlserver' ? 'mssql' : proto,
      name,
      host: u.hostname,
      port: u.port ? Number(u.port) : undefined,
      user: u.username ? decodeURIComponent(u.username) : undefined,
      password,
      database: u.pathname.replace(/^\//, '') || undefined,
      source,
    };
  }
  if (proto === 'file' || proto === 'sqlite') return { type: 'sqlite', name, file: raw.replace(/^(file|sqlite):(\/\/)?/, ''), source };
  return undefined;
}
