import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConnectionManager } from './connectionManager';
import { ConnectionStore } from './connectionStore';
import { describeError } from './drivers/util';
import { DB_TYPES, StoredConnection } from './types';

interface FormData {
  conn: StoredConnection;
  password?: string;
  /** true se já existe senha salva (o campo vem vazio por segurança). */
  hasSavedPassword?: boolean;
}

/** Formulário de conexão (criar / editar), em uma aba do editor. */
export class ConnectionForm {
  private static panels = new Map<string, vscode.WebviewPanel>();

  static async open(
    extUri: vscode.Uri,
    store: ConnectionStore,
    manager: ConnectionManager,
    existing?: StoredConnection,
    prefill?: Partial<StoredConnection> & { password?: string },
  ) {
    const key = existing?.id ?? 'new:' + Date.now();
    const open = ConnectionForm.panels.get(key);
    if (open) {
      open.reveal();
      return;
    }
    const hasFolder = !!vscode.workspace.workspaceFolders?.length;
    const conn: StoredConnection = existing
      ? { ...existing }
      : {
          id: crypto.randomUUID(),
          name: '',
          type: 'mysql',
          host: 'localhost',
          port: 3306,
          scope: hasFolder ? 'project' : 'global',
          savePassword: true,
          folder: vscode.workspace.workspaceFolders?.[0]?.uri.toString(),
          ...prefill,
        };
    const data: FormData = {
      conn,
      password: prefill?.password,
      hasSavedPassword: existing ? !!(await store.getPassword(existing.id)) : false,
    };

    const media = vscode.Uri.joinPath(extUri, 'media');
    const panel = vscode.window.createWebviewPanel('bancada.connectionForm', existing ? `Editar: ${existing.name}` : 'Nova conexão', vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [media],
      retainContextWhenHidden: true,
    });
    ConnectionForm.panels.set(key, panel);
    panel.onDidDispose(() => ConnectionForm.panels.delete(key));
    panel.iconPath = vscode.Uri.joinPath(media, 'database.svg');
    const nonce = crypto.randomBytes(16).toString('hex');
    const csp = `default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}';`;
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => ({ uri: f.uri.toString(), name: f.name }));
    panel.webview.html = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<link rel="stylesheet" href="${panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'form.css'))}">
</head><body><div id="app"></div>
<script nonce="${nonce}">window.__INIT__ = ${JSON.stringify({ data, types: DB_TYPES, folders, isEdit: !!existing }).replace(/</g, '\\u003c')};</script>
<script nonce="${nonce}" src="${panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'form.js'))}"></script>
</body></html>`;

    panel.webview.onDidReceiveMessage(async (m: { type: string; conn: StoredConnection; password?: string; clearPassword?: boolean }) => {
      if (m.type === 'browse') {
        const uri = await vscode.window.showOpenDialog({
          canSelectMany: false,
          defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
          filters: { SQLite: ['db', 'sqlite', 'sqlite3', 'db3'], 'Todos os arquivos': ['*'] },
        });
        if (uri?.[0]) {
          // Caminho relativo ao projeto, para funcionar na máquina de outras pessoas.
          const folder = m.conn.folder ? vscode.Uri.parse(m.conn.folder).fsPath : undefined;
          const rel = folder && m.conn.scope === 'project' ? path.relative(folder, uri[0].fsPath) : '';
          const file = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.replace(/\\/g, '/') : uri[0].fsPath;
          panel.webview.postMessage({ type: 'file', file });
        }
        return;
      }
      const conn = normalize(m.conn);
      let password = m.password || undefined;
      if (!password && existing && !m.clearPassword) password = await store.getPassword(existing.id);
      if (m.type === 'test') {
        try {
          await manager.test(conn, password);
          panel.webview.postMessage({ type: 'testResult', ok: true, message: 'Conexão bem-sucedida!' });
        } catch (e) {
          const target = conn.type === 'sqlite' ? conn.file : conn.url || (conn.host ? `${conn.host}${conn.port ? ':' + conn.port : ''}` : undefined);
          panel.webview.postMessage({ type: 'testResult', ok: false, message: describeError(e, target) });
        }
      }
      if (m.type === 'save') {
        if (!conn.name.trim()) {
          panel.webview.postMessage({ type: 'testResult', ok: false, message: 'Informe um nome.' });
          return;
        }
        try {
          if (existing) await manager.disconnect(existing.id);
          const pw = m.clearPassword ? null : m.password ? m.password : undefined;
          await store.save(conn, pw);
          vscode.window.showInformationMessage(
            `Conexão "${conn.name}" salva ${conn.scope === 'project' ? 'no projeto (.vscode/database.json)' : 'globalmente'}.`,
          );
          panel.dispose();
        } catch (e) {
          panel.webview.postMessage({ type: 'testResult', ok: false, message: describeError(e) });
        }
      }
    });
  }
}

function normalize(c: StoredConnection): StoredConnection {
  const out: StoredConnection = { ...c, name: c.name.trim() };
  out.port = c.port ? Number(c.port) : undefined;
  for (const k of ['host', 'user', 'database', 'file', 'url', 'group', 'color'] as const) {
    if (typeof out[k] === 'string') out[k] = (out[k] as string).trim() || undefined;
  }
  if (out.type === 'sqlite') {
    out.host = out.port = out.user = out.url = undefined;
  } else {
    out.file = undefined;
  }
  if (out.scope === 'global') out.folder = undefined;
  return out;
}
