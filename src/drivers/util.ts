import { CellValue, QueryResult } from '../types';

/** Converte qualquer valor vindo de um driver em algo exibível na grade. */
export function toCell(v: unknown): CellValue {
  if (v === null || v === undefined) return null;
  switch (typeof v) {
    case 'string':
    case 'number':
    case 'boolean':
      return v;
    case 'bigint':
      return v.toString();
    case 'object':
      if (v instanceof Date) return isNaN(v.getTime()) ? String(v) : v.toISOString();
      if (Buffer.isBuffer(v)) return bufferToCell(v);
      if (v instanceof Uint8Array) return bufferToCell(Buffer.from(v));
      return stringifyValue(v);
    default:
      return String(v);
  }
}

function bufferToCell(b: Buffer): string {
  const text = b.toString('utf8');
  // Mostra como texto se for UTF-8 imprimível; senão, hexadecimal.
  if (!/[\u0000-\u0008\u000e-\u001f�]/.test(text)) return text;
  const hex = b.subarray(0, 512).toString('hex');
  return '0x' + hex + (b.length > 512 ? `… (${b.length} bytes)` : '');
}

/** JSON legível para objetos aninhados (ObjectId, Decimal128, Date...). */
export function stringifyValue(v: unknown): string {
  try {
    return JSON.stringify(v, (_k, val) => {
      if (typeof val === 'bigint') return val.toString();
      if (val && typeof val === 'object') {
        const bsontype = (val as { _bsontype?: string })._bsontype;
        if (bsontype === 'ObjectId' || bsontype === 'ObjectID') return `ObjectId("${String(val)}")`;
        if (bsontype === 'Decimal128' || bsontype === 'Long' || bsontype === 'Int32' || bsontype === 'Double') return String(val);
        if (bsontype === 'Binary') return `Binary(${(val as { length?: () => number }).length?.() ?? '?'} bytes)`;
        if (val.type === 'Buffer' && Array.isArray(val.data)) return `Buffer(${val.data.length} bytes)`;
      }
      return val;
    });
  } catch {
    return String(v);
  }
}

/** Monta colunas a partir da união das chaves de uma lista de objetos. */
export function rowsFromObjects(objs: Record<string, unknown>[], cell: (v: unknown) => CellValue = toCell) {
  const columns: string[] = [];
  const seen = new Set<string>();
  for (const o of objs) {
    for (const k of Object.keys(o)) {
      if (!seen.has(k)) {
        seen.add(k);
        columns.push(k);
      }
    }
  }
  const rows = objs.map((o) => columns.map((c) => (c in o ? cell(o[c]) : null)));
  return { columns, rows };
}

export interface Statement {
  text: string;
  start: number;
  end: number;
}

/**
 * Divide SQL em instruções separadas por ';', respeitando strings, identificadores
 * entre aspas/crases/colchetes, comentários e blocos $tag$ do PostgreSQL.
 */
export function splitSql(text: string): Statement[] {
  const out: Statement[] = [];
  let start = 0;
  let i = 0;
  const n = text.length;
  const push = (end: number) => {
    const raw = text.slice(start, end);
    if (stripComments(raw).trim()) {
      const lead = raw.length - raw.trimStart().length;
      out.push({ text: raw.trim(), start: start + lead, end });
    }
  };
  while (i < n) {
    const c = text[i];
    const next = text[i + 1];
    if (c === '-' && next === '-') {
      const nl = text.indexOf('\n', i);
      i = nl < 0 ? n : nl + 1;
    } else if (c === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      // comentário MySQL
      const nl = text.indexOf('\n', i);
      i = nl < 0 ? n : nl + 1;
    } else if (c === '/' && next === '*') {
      const close = text.indexOf('*/', i + 2);
      i = close < 0 ? n : close + 2;
    } else if (c === "'" || c === '"' || c === '`') {
      i = skipQuoted(text, i, c);
    } else if (c === '[') {
      const close = text.indexOf(']', i + 1);
      i = close < 0 ? n : close + 1;
    } else if (c === '$') {
      const m = /^\$[A-Za-z_]*\$/.exec(text.slice(i));
      if (m) {
        const close = text.indexOf(m[0], i + m[0].length);
        i = close < 0 ? n : close + m[0].length;
      } else i++;
    } else if (c === ';') {
      push(i);
      start = i + 1;
      i++;
    } else {
      i++;
    }
  }
  push(n);
  return out;
}

function skipQuoted(text: string, i: number, q: string): number {
  i++;
  while (i < text.length) {
    if (text[i] === '\\' && q !== '`') {
      i += 2;
      continue;
    }
    if (text[i] === q) {
      if (text[i + 1] === q) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return i;
}

function stripComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
}

/** Instrução SQL que contém o cursor (offset no texto). */
export function statementAt(text: string, offset: number): Statement | undefined {
  const stmts = splitSql(text);
  if (!stmts.length) return undefined;
  for (const s of stmts) {
    if (offset <= s.end) {
      // cursor antes do início desta instrução: pertence à anterior se estiver na mesma linha do ';'
      if (offset < s.start) {
        const prev = stmts[stmts.indexOf(s) - 1];
        if (prev && !text.slice(prev.end, offset).includes('\n')) return prev;
      }
      return s;
    }
  }
  return stmts[stmts.length - 1];
}

/** Bloco de texto delimitado por linhas em branco (usado no console do MongoDB). */
export function blockAt(text: string, offset: number): Statement | undefined {
  const lines = text.split(/\r?\n/);
  let pos = 0;
  let line = 0;
  for (; line < lines.length; line++) {
    const len = lines[line].length + 1;
    if (offset < pos + len) break;
    pos += len;
  }
  line = Math.min(line, lines.length - 1);
  // Se o cursor está numa linha vazia, usa o bloco logo acima.
  while (line > 0 && !lines[line].trim()) line--;
  let a = line;
  let b = line;
  while (a > 0 && lines[a - 1].trim()) a--;
  while (b < lines.length - 1 && lines[b + 1].trim()) b++;
  const block = lines.slice(a, b + 1).join('\n');
  if (!block.trim()) return undefined;
  const start = lines.slice(0, a).reduce((s, l) => s + l.length + 1, 0);
  return { text: block, start, end: start + block.length };
}

export async function timed<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const t = Date.now();
  const r = await fn();
  return [r, Date.now() - t];
}

export function errorResult(title: string, e: unknown, durationMs = 0): QueryResult {
  const msg = e instanceof Error ? e.message : String(e);
  return { title, columns: [], rows: [], error: msg, durationMs };
}

export function shortTitle(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > 60 ? one.slice(0, 57) + '…' : one;
}

/** Substitui <password> numa string de conexão. */
export function fillPassword(url: string, password?: string): string {
  return password ? url.replace(/<password>/gi, encodeURIComponent(password)) : url;
}
