import * as vscode from 'vscode';
import { ConnectionConfig, StoredConnection } from './types';

const PROJECT_FILE = '.vscode/database.json';
const GLOBAL_KEY = 'dbm.globalConnections';
const secretKey = (id: string) => `dbm.password.${id}`;

/**
 * Conexões vêm de dois lugares:
 *  - projeto: <pasta>/.vscode/database.json (pode ir para o git, sem senhas)
 *  - global: globalState do VS Code (aparece em todos os projetos)
 * Senhas ficam sempre no SecretStorage (cofre do sistema operacional).
 */
export class ConnectionStore implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private project: StoredConnection[] = [];
  private disposables: vscode.Disposable[] = [];

  constructor(private ctx: vscode.ExtensionContext) {
    const watcher = vscode.workspace.createFileSystemWatcher('**/.vscode/database.json');
    const reload = () => this.reload();
    watcher.onDidChange(reload);
    watcher.onDidCreate(reload);
    watcher.onDidDelete(reload);
    this.disposables.push(watcher, this.emitter, vscode.workspace.onDidChangeWorkspaceFolders(reload));
  }

  dispose() {
    this.disposables.forEach((d) => d.dispose());
  }

  async reload() {
    const list: StoredConnection[] = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const uri = vscode.Uri.joinPath(folder.uri, PROJECT_FILE);
      try {
        const raw = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
        const parsed = JSON.parse(stripJsonComments(raw)) as { connections?: ConnectionConfig[] };
        for (const c of parsed.connections ?? []) {
          if (c && c.id && c.type) list.push({ ...c, scope: 'project', folder: folder.uri.toString(), folderName: folder.name });
        }
      } catch (e) {
        if (!(e instanceof vscode.FileSystemError) && (e as { code?: string }).code !== 'FileNotFound') {
          vscode.window.showWarningMessage(`Bancada: não foi possível ler ${folder.name}/${PROJECT_FILE}: ${(e as Error).message}`);
        }
      }
    }
    this.project = list;
    this.emitter.fire();
  }

  all(): StoredConnection[] {
    const global = this.ctx.globalState.get<ConnectionConfig[]>(GLOBAL_KEY, []).map((c) => ({ ...c, scope: 'global' as const }));
    return [...this.project, ...global];
  }

  get(id: string): StoredConnection | undefined {
    return this.all().find((c) => c.id === id);
  }

  /** Salva (cria ou atualiza). Se a conexão mudou de escopo, remove do lugar antigo. */
  async save(conn: StoredConnection, password?: string | null) {
    const previous = this.get(conn.id);
    if (previous && (previous.scope !== conn.scope || previous.folder !== conn.folder)) await this.removeFromScope(previous);
    if (conn.scope === 'global') {
      const list = this.ctx.globalState.get<ConnectionConfig[]>(GLOBAL_KEY, []).filter((c) => c.id !== conn.id);
      list.push(clean(conn));
      await this.ctx.globalState.update(GLOBAL_KEY, list);
    } else {
      const folder = conn.folder ? vscode.Uri.parse(conn.folder) : vscode.workspace.workspaceFolders?.[0]?.uri;
      if (!folder) throw new Error('Abra uma pasta de projeto para salvar conexões no projeto.');
      await this.updateProjectFile(folder, (list) => {
        const i = list.findIndex((c) => c.id === conn.id);
        if (i >= 0) list[i] = clean(conn);
        else list.push(clean(conn));
      });
    }
    // null = apagar senha salva; undefined = manter
    if (password === null || conn.savePassword === false) await this.ctx.secrets.delete(secretKey(conn.id));
    else if (password !== undefined) await this.ctx.secrets.store(secretKey(conn.id), password);
    await this.reload();
  }

  async remove(conn: StoredConnection) {
    await this.removeFromScope(conn);
    await this.ctx.secrets.delete(secretKey(conn.id));
    await this.reload();
  }

  private async removeFromScope(conn: StoredConnection) {
    if (conn.scope === 'global') {
      const list = this.ctx.globalState.get<ConnectionConfig[]>(GLOBAL_KEY, []).filter((c) => c.id !== conn.id);
      await this.ctx.globalState.update(GLOBAL_KEY, list);
    } else if (conn.folder) {
      await this.updateProjectFile(vscode.Uri.parse(conn.folder), (list) => {
        const i = list.findIndex((c) => c.id === conn.id);
        if (i >= 0) list.splice(i, 1);
      });
    }
  }

  private async updateProjectFile(folder: vscode.Uri, mutate: (list: ConnectionConfig[]) => void) {
    const uri = vscode.Uri.joinPath(folder, PROJECT_FILE);
    let data: { connections: ConnectionConfig[]; [k: string]: unknown } = { connections: [] };
    try {
      data = JSON.parse(stripJsonComments(Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8')));
      data.connections ??= [];
    } catch {
      // arquivo novo
    }
    mutate(data.connections);
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(folder, '.vscode'));
    await vscode.workspace.fs.writeFile(uri, Buffer.from(JSON.stringify(data, null, 2) + '\n', 'utf8'));
  }

  projectFileUri(folder?: vscode.Uri): vscode.Uri | undefined {
    const f = folder ?? vscode.workspace.workspaceFolders?.[0]?.uri;
    return f && vscode.Uri.joinPath(f, PROJECT_FILE);
  }

  getPassword(id: string) {
    return this.ctx.secrets.get(secretKey(id));
  }

  setPassword(id: string, password: string) {
    return this.ctx.secrets.store(secretKey(id), password);
  }
}

/** Remove campos que só existem em memória antes de gravar. */
function clean(c: StoredConnection): ConnectionConfig {
  const { scope: _s, folder: _f, folderName: _n, ...rest } = c;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rest)) if (v !== undefined && v !== '' && v !== null) out[k] = v;
  return out as unknown as ConnectionConfig;
}

/** Permite comentários // e /* *\/ no database.json (como os outros arquivos de .vscode). */
function stripJsonComments(s: string): string {
  let out = '';
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      out += c;
      if (c === '\\') out += s[++i] ?? '';
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === '/' && s[i + 1] === '/') {
      while (i < s.length && s[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && s[i + 1] === '*') {
      i = s.indexOf('*/', i + 2);
      if (i < 0) break;
      i++;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}
