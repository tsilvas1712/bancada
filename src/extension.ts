import * as crypto from 'crypto';
import { describeError } from './drivers/util';
import * as vscode from 'vscode';
import { ConnectionForm } from './connectionForm';
import { ConnectionManager } from './connectionManager';
import { ConnectionStore } from './connectionStore';
import { Consoles } from './consoles';
import { detectConnections, parseEnv } from './envDetect';
import { ResultsView } from './resultsView';
import { DatabaseTree, TreeElement } from './tree';
import { DB_TYPES, StoredConnection } from './types';

export async function activate(ctx: vscode.ExtensionContext) {
  const store = new ConnectionStore(ctx);
  const manager = new ConnectionManager(store, vscode.Uri.joinPath(ctx.extensionUri, 'dist').fsPath);
  const tree = new DatabaseTree(store, manager);
  const results = new ResultsView(ctx.extensionUri);
  const consoles = new Consoles(ctx, store, manager, results);

  const treeView = vscode.window.createTreeView('bancada.connections', { treeDataProvider: tree, showCollapseAll: true });

  ctx.subscriptions.push(
    store,
    manager,
    consoles,
    treeView,
    vscode.window.registerWebviewViewProvider(ResultsView.id, results, { webviewOptions: { retainContextWhenHidden: true } }),
  );

  /** Conexão a partir do argumento do comando (item da árvore) ou de uma escolha. */
  const pickConn = async (el?: TreeElement): Promise<StoredConnection | undefined> => {
    if (el && (el.type === 'conn' || el.type === 'node')) return store.get(el.conn.id) ?? el.conn;
    const sel = treeView.selection[0];
    if (sel && (sel.type === 'conn' || sel.type === 'node')) return sel.conn;
    const all = store.all();
    if (!all.length) {
      vscode.commands.executeCommand('bancada.addConnection');
      return undefined;
    }
    const pick = await vscode.window.showQuickPick(
      all.map((c) => ({ label: c.name, description: DB_TYPES.find((t) => t.type === c.type)?.label, c })),
      { title: 'Escolha a conexão' },
    );
    return pick?.c;
  };

  const reg = (id: string, fn: (...args: any[]) => unknown) =>
    ctx.subscriptions.push(
      vscode.commands.registerCommand(id, async (...args: any[]) => {
        try {
          await fn(...args);
        } catch (e) {
          vscode.window.showErrorMessage(`Bancada: ${describeError(e)}`, { modal: false });
        }
      }),
    );

  reg('bancada.addConnection', () => ConnectionForm.open(ctx.extensionUri, store, manager));

  reg('bancada.editConnection', async (el?: TreeElement) => {
    const conn = await pickConn(el);
    if (conn) await ConnectionForm.open(ctx.extensionUri, store, manager, conn);
  });

  reg('bancada.duplicateConnection', async (el?: TreeElement) => {
    const conn = await pickConn(el);
    if (!conn) return;
    const { id: _id, ...rest } = conn;
    await ConnectionForm.open(ctx.extensionUri, store, manager, undefined, { ...rest, name: `${conn.name} (cópia)` });
  });

  reg('bancada.removeConnection', async (el?: TreeElement) => {
    const conn = await pickConn(el);
    if (!conn) return;
    const where = conn.scope === 'project' ? 'do .vscode/database.json' : 'das conexões globais';
    const ok = await vscode.window.showWarningMessage(`Excluir a conexão "${conn.name}" ${where}? A senha salva também será apagada.`, { modal: true }, 'Excluir');
    if (ok !== 'Excluir') return;
    await manager.disconnect(conn.id);
    await store.remove(conn);
  });

  reg('bancada.connect', async (el?: TreeElement) => {
    const conn = await pickConn(el);
    if (!conn) return;
    await manager.get(conn);
  });

  reg('bancada.disconnect', async (el?: TreeElement) => {
    const conn = await pickConn(el);
    if (conn) await manager.disconnect(conn.id);
  });

  reg('bancada.refresh', async (el?: TreeElement) => {
    if (!el) {
      await store.reload();
      consoles.clearSchemaCache();
    } else if (el.type === 'conn' || el.type === 'node') {
      consoles.clearSchemaCache(el.conn.id);
      tree.refresh(el);
    } else tree.refresh();
  });

  reg('bancada.newConsole', async (el?: TreeElement) => {
    const conn = await pickConn(el);
    if (!conn) return;
    let database = conn.database;
    if (el?.type === 'node') {
      const driver = await manager.get(conn);
      database = driver.databaseOf?.(el.data) ?? database;
    }
    await consoles.newConsole(conn, database);
  });

  reg('bancada.openData', async (el?: TreeElement) => {
    if (!el || el.type !== 'node') return;
    const driver = await manager.get(el.conn);
    const limit = vscode.workspace.getConfiguration('bancada').get<number>('openDataLimit', 200);
    const query = driver.openQuery(el.data, limit);
    await consoles.run(el.conn, query, driver.databaseOf?.(el.data));
  });

  reg('bancada.copyName', async (el?: TreeElement) => {
    if (el?.type === 'node') await vscode.env.clipboard.writeText(el.data.label);
  });

  reg('bancada.execute', () => consoles.execute(false));
  reg('bancada.executeAll', () => consoles.execute(true));
  reg('bancada.attachConsole', () => consoles.attach());

  reg('bancada.openProjectConfig', async () => {
    const uri = store.projectFileUri();
    if (!uri) {
      vscode.window.showInformationMessage('Abra uma pasta de projeto para ter conexões por projeto.');
      return;
    }
    try {
      await vscode.workspace.fs.stat(uri);
    } catch {
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
      await vscode.workspace.fs.writeFile(uri, Buffer.from('{\n  "connections": []\n}\n'));
    }
    await vscode.window.showTextDocument(uri);
  });

  reg('bancada.detectEnv', async () => {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (!folders.length) {
      vscode.window.showInformationMessage('Abra uma pasta de projeto para detectar conexões no .env.');
      return;
    }
    const found = [];
    for (const folder of folders) {
      for (const name of ['.env', '.env.local', '.env.development']) {
        try {
          const raw = Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder.uri, name))).toString('utf8');
          for (const d of detectConnections(parseEnv(raw), `${folder.name}/${name}`, folder.name)) found.push({ d, folder });
        } catch {
          // arquivo não existe
        }
      }
    }
    if (!found.length) {
      vscode.window.showInformationMessage('Nenhuma conexão encontrada nos arquivos .env do projeto.');
      return;
    }
    const picks = await vscode.window.showQuickPick(
      found.map(({ d, folder }) => ({
        label: d.name,
        description: `${DB_TYPES.find((t) => t.type === d.type)?.label} · ${d.file ?? d.url?.replace(/\/\/[^@/]*@/, '//***@') ?? `${d.host ?? ''}${d.port ? ':' + d.port : ''}${d.database ? '/' + d.database : ''}`}`,
        detail: `de ${d.source}`,
        picked: true,
        d,
        folder,
      })),
      { canPickMany: true, title: 'Conexões encontradas no .env — escolha quais salvar no projeto' },
    );
    if (!picks?.length) return;
    for (const p of picks) {
      const { password, source: _s, ...rest } = p.d;
      const conn: StoredConnection = {
        ...rest,
        id: crypto.randomUUID(),
        port: rest.port ?? DB_TYPES.find((t) => t.type === rest.type)?.port,
        scope: 'project',
        folder: p.folder.uri.toString(),
        savePassword: true,
      };
      await store.save(conn, password);
    }
    vscode.window.showInformationMessage(`${picks.length} conexão(ões) salva(s) em .vscode/database.json (senhas no cofre do sistema).`);
  });

  await store.reload();
}

export function deactivate() {
  // drivers são fechados pelo dispose do ConnectionManager
}
