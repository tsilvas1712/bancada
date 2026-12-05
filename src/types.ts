// Tipos compartilhados. Este arquivo e a pasta drivers/ não importam 'vscode',
// assim os drivers podem ser testados fora do editor (test/smoke.ts).

export type DbType = 'mysql' | 'mariadb' | 'postgres' | 'mssql' | 'sqlite' | 'mongodb' | 'redis';

export const DB_TYPES: { type: DbType; label: string; port?: number; language: ConsoleLanguage }[] = [
  { type: 'mysql', label: 'MySQL', port: 3306, language: 'sql' },
  { type: 'mariadb', label: 'MariaDB', port: 3306, language: 'sql' },
  { type: 'postgres', label: 'PostgreSQL', port: 5432, language: 'sql' },
  { type: 'mssql', label: 'SQL Server', port: 1433, language: 'sql' },
  { type: 'sqlite', label: 'SQLite', language: 'sql' },
  { type: 'mongodb', label: 'MongoDB', port: 27017, language: 'javascript' },
  { type: 'redis', label: 'Redis', port: 6379, language: 'redis' },
];

export type ConsoleLanguage = 'sql' | 'javascript' | 'redis';

/** O que é gravado em .vscode/database.json (sem senha). */
export interface ConnectionConfig {
  id: string;
  name: string;
  type: DbType;
  host?: string;
  port?: number;
  user?: string;
  database?: string;
  file?: string;
  url?: string;
  ssl?: boolean;
  savePassword?: boolean;
  color?: string;
  group?: string;
}

export type ConnectionScope = 'project' | 'global';

export interface StoredConnection extends ConnectionConfig {
  scope: ConnectionScope;
  /** URI da pasta do workspace (conexões de projeto). */
  folder?: string;
  /** Nome da pasta do workspace, mostrado em workspaces com várias pastas. */
  folderName?: string;
}

export type NodeKind =
  | 'database'
  | 'schema'
  | 'table'
  | 'view'
  | 'column'
  | 'collection'
  | 'index'
  | 'key'
  | 'info';

/** Um nó da árvore abaixo de uma conexão. */
export interface NodeData {
  kind: NodeKind;
  label: string;
  description?: string;
  tooltip?: string;
  /** Contexto do nó: database, schema, table, key, type... */
  path: Record<string, string>;
  expandable: boolean;
  /** Tem "Ver dados" (tabela, view, coleção, chave). */
  openable?: boolean;
  /** Id de um codicon. */
  icon?: string;
}

export interface QueryResult {
  title: string;
  columns: string[];
  rows: CellValue[][];
  affectedRows?: number;
  message?: string;
  error?: string;
  durationMs: number;
  truncated?: boolean;
}

export type CellValue = string | number | boolean | null;

export interface ExecContext {
  database?: string;
  maxRows: number;
}

export interface Driver {
  readonly language: ConsoleLanguage;
  connect(): Promise<void>;
  close(): Promise<void>;
  /** Filhos de um nó (undefined = raiz da conexão). */
  children(parent?: NodeData): Promise<NodeData[]>;
  /** Executa um texto (uma ou mais instruções). Devolve um resultado por instrução. */
  execute(text: string, ctx: ExecContext): Promise<QueryResult[]>;
  /** Texto da consulta usada em "Ver dados". */
  openQuery(node: NodeData, limit: number): string;
  /** Banco que o console deve usar ao abrir a partir deste nó. */
  databaseOf?(node: NodeData): string | undefined;
  /** Tabelas e colunas para o autocomplete (só SQL). */
  schemaInfo?(database?: string): Promise<{ name: string; columns: string[] }[]>;
}

export interface DriverOptions {
  /** Pasta onde está o sql-wasm.wasm (dist/). */
  assetsDir: string;
  /** Pasta base para caminhos relativos (pasta do projeto). */
  baseDir?: string;
}
