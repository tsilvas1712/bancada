import * as vscode from 'vscode';
import { ConnectionManager } from './connectionManager';
import { ConnectionStore } from './connectionStore';
import { blockAt, describeError, statementAt } from './drivers/util';
import { ResultsView } from './resultsView';
import { DB_TYPES, StoredConnection } from './types';

interface Binding {
  connId: string;
  database?: string;
}

const BINDINGS_KEY = 'dbm.consoleBindings';
const EXT: Record<string, string> = { sql: 'sql', javascript: 'mongodb.js', redis: 'redis' };

/**
 * Consoles: qualquer arquivo (.sql, .redis, .js) pode ser vinculado a uma conexão.
 * "Novo console" cria um arquivo no armazenamento do workspace (fora do repositório),
 * assim os consoles continuam lá quando o projeto é reaberto, como no DataGrip.
 */
export class Consoles implements vscode.Disposable {
  private bindings: Record<string, Binding>;
  private status: vscode.StatusBarItem;
  private disposables: vscode.Disposable[] = [];
  private schemaCache = new Map<string, Promise<{ name: string; columns: string[] }[]>>();

  constructor(
    private ctx: vscode.ExtensionContext,
    private store: ConnectionStore,
    private manager: ConnectionManager,
    private results: ResultsView,
  ) {
    this.bindings = ctx.workspaceState.get<Record<string, Binding>>(BINDINGS_KEY, {});
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.status.command = 'bancada.attachConsole';
    this.disposables.push(
      this.status,
      vscode.window.onDidChangeActiveTextEditor(() => this.updateContext()),
      store.onDidChange(() => this.updateContext()),
      manager.onDidChangeState((id) => this.schemaCache.delete(id)),
      vscode.languages.registerCompletionItemProvider([{ language: 'sql' }], { provideCompletionItems: (d, p) => this.complete(d, p) }, '.', ' '),
    );
    this.updateContext();
  }

  dispose() {
    this.disposables.forEach((d) => d.dispose());
  }

  bindingOf(doc: vscode.TextDocument): Binding | undefined {
    return this.bindings[doc.uri.toString()];
  }

  private async bind(uri: vscode.Uri, b: Binding) {
    this.bindings[uri.toString()] = b;
    await this.ctx.workspaceState.update(BINDINGS_KEY, this.bindings);
    this.updateContext();
  }

  private updateContext() {
    const editor = vscode.window.activeTextEditor;
    const b = editor && this.bindingOf(editor.document);
    const conn = b && this.store.get(b.connId);
    vscode.commands.executeCommand('setContext', 'bancada.consoleAttached', !!conn);
    if (conn) {
      this.status.text = `$(database) ${conn.name}${b!.database ? ' / ' + b!.database : ''}`;
      this.status.tooltip = 'Conexão deste console — clique para trocar';
      this.status.show();
    } else {
      this.status.hide();
    }
  }

  clearSchemaCache(connId?: string) {
    if (connId) this.schemaCache.delete(connId);
    else this.schemaCache.clear();
  }

  /** Cria e abre um console para a conexão. */
  async newConsole(conn: StoredConnection, database?: string, initialText = '') {
    const lang = DB_TYPES.find((t) => t.type === conn.type)!.language;
    let doc: vscode.TextDocument;
    const dir = this.ctx.storageUri ?? this.ctx.globalStorageUri;
    try {
      const folder = vscode.Uri.joinPath(dir, 'consoles');
      await vscode.workspace.fs.createDirectory(folder);
      const safe = conn.name.replace(/[^\w.-]+/g, '_');
      let n = 1;
      let uri: vscode.Uri;
      for (;;) {
        uri = vscode.Uri.joinPath(folder, `${safe}${n > 1 ? `_${n}` : ''}.${EXT[lang]}`);
        try {
          await vscode.workspace.fs.stat(uri);
          if (!initialText) {
            // Reaproveita um console vazio existente
            const existing = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
            if (!existing.trim()) break;
          }
          n++;
        } catch {
          await vscode.workspace.fs.writeFile(uri, Buffer.from(''));
          break;
        }
      }
      doc = await vscode.workspace.openTextDocument(uri);
    } catch {
      doc = await vscode.workspace.openTextDocument({ language: lang === 'redis' ? 'redis' : lang, content: '' });
    }
    await this.bind(doc.uri, { connId: conn.id, database });
    const editor = await vscode.window.showTextDocument(doc);
    if (initialText) {
      await editor.edit((e) => e.insert(new vscode.Position(doc.lineCount, 0), (doc.getText().trim() ? '\n\n' : '') + initialText));
      const end = doc.lineAt(doc.lineCount - 1).range.end;
      editor.selection = new vscode.Selection(end, end);
    }
    this.updateContext();
    return editor;
  }

  /** Vincula o arquivo ativo a uma conexão (e opcionalmente a um banco). */
  async attach() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    const conns = this.store.all();
    if (!conns.length) {
      const pick = await vscode.window.showInformationMessage('Nenhuma conexão cadastrada.', 'Nova conexão');
      if (pick) vscode.commands.executeCommand('bancada.addConnection');
      return;
    }
    const current = this.bindingOf(editor.document);
    const pick = await vscode.window.showQuickPick(
      conns.map((c) => ({
        label: c.name,
        description: `${DB_TYPES.find((t) => t.type === c.type)?.label}${c.scope === 'global' ? ' · global' : ''}`,
        picked: current?.connId === c.id,
        conn: c,
      })),
      { title: 'Conexão deste arquivo' },
    );
    if (!pick) return;
    const database = await vscode.window.showInputBox({
      title: 'Banco / schema padrão (opcional)',
      value: current?.connId === pick.conn.id ? current.database ?? pick.conn.database ?? '' : pick.conn.database ?? '',
      prompt: pick.conn.type === 'redis' ? 'Número do db (0-15)' : 'Deixe vazio para usar o padrão da conexão',
    });
    if (database === undefined) return;
    await this.bind(editor.document.uri, { connId: pick.conn.id, database: database || undefined });
  }

  async execute(all: boolean) {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    let b = this.bindingOf(editor.document);
    if (!b || !this.store.get(b.connId)) {
      await this.attach();
      b = this.bindingOf(editor.document);
      if (!b) return;
    }
    const conn = this.store.get(b.connId)!;
    const lang = DB_TYPES.find((t) => t.type === conn.type)!.language;
    const doc = editor.document;
    const text = doc.getText();
    let range: vscode.Range | undefined;
    if (all) {
      range = new vscode.Range(doc.positionAt(0), doc.positionAt(text.length));
    } else if (!editor.selection.isEmpty) {
      range = editor.selection;
    } else {
      const offset = doc.offsetAt(editor.selection.active);
      if (lang === 'redis') {
        range = doc.lineAt(editor.selection.active.line).range;
      } else {
        const st = lang === 'sql' ? statementAt(text, offset) : blockAt(text, offset);
        if (st) range = new vscode.Range(doc.positionAt(st.start), doc.positionAt(st.end));
      }
    }
    const query = range ? doc.getText(range) : '';
    if (!query.trim()) {
      vscode.window.showInformationMessage('Nada para executar.');
      return;
    }
    if (range && !all) flash(editor, range);
    await this.run(conn, query, b.database);
  }

  /** Executa um texto numa conexão e mostra na grade. */
  async run(conn: StoredConnection, query: string, database?: string) {
    await this.results.show({ connection: conn.name, results: [], running: true });
    try {
      const driver = await this.manager.get(conn);
      const maxRows = vscode.workspace.getConfiguration('bancada').get<number>('maxRows', 1000);
      const results = await driver.execute(query, { database, maxRows });
      await this.results.show({ connection: conn.name + (database ? ` / ${database}` : ''), results });
      // DDL pode ter mudado tabelas: invalida o autocomplete.
      if (/\b(create|alter|drop|rename)\b/i.test(query)) this.schemaCache.delete(conn.id);
    } catch (e) {
      await this.results.show({
        connection: conn.name,
        results: [{ title: 'Erro', columns: [], rows: [], error: describeError(e), durationMs: 0 }],
      });
    }
  }

  private async complete(doc: vscode.TextDocument, pos: vscode.Position): Promise<vscode.CompletionItem[] | undefined> {
    const b = this.bindingOf(doc);
    const conn = b && this.store.get(b.connId);
    if (!conn || !this.manager.isConnected(conn.id)) return undefined;
    const driver = await this.manager.get(conn);
    if (!driver.schemaInfo) return undefined;
    const key = `${conn.id}`;
    let p = this.schemaCache.get(key);
    if (!p) {
      p = driver.schemaInfo(b!.database).catch(() => []);
      this.schemaCache.set(key, p);
    }
    const tables = await p;
    const before = doc.lineAt(pos.line).text.slice(0, pos.character);
    const dotted = /([\w"`\[\]]+)\.\w*$/.exec(before);
    if (dotted) {
      // tabela. → colunas (também resolve aliases simples: FROM users u → u.)
      const word = dotted[1].replace(/["`\[\]]/g, '');
      const text = doc.getText();
      const aliasRe = new RegExp(`([\\w.]+)\\s+(?:as\\s+)?${escapeRe(word)}\\b`, 'i');
      const target = tables.find((t) => t.name.toLowerCase() === word.toLowerCase()) ??
        tables.find((t) => t.name.toLowerCase() === (aliasRe.exec(text)?.[1] ?? '').replace(/["`]/g, '').toLowerCase());
      if (target) return target.columns.map((c) => new vscode.CompletionItem(c, vscode.CompletionItemKind.Field));
      return undefined;
    }
    const items: vscode.CompletionItem[] = [];
    for (const t of tables) {
      const it = new vscode.CompletionItem(t.name, vscode.CompletionItemKind.Struct);
      it.detail = `tabela · ${t.columns.length} colunas`;
      items.push(it);
      for (const c of t.columns) {
        const ci = new vscode.CompletionItem({ label: c, description: t.name }, vscode.CompletionItemKind.Field);
        ci.sortText = 'z' + c;
        items.push(ci);
      }
    }
    for (const k of KEYWORDS) {
      const it = new vscode.CompletionItem(k, vscode.CompletionItemKind.Keyword);
      it.sortText = 'zz' + k;
      items.push(it);
    }
    return items;
  }
}

const KEYWORDS = [
  'SELECT', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'IS NULL', 'IS NOT NULL', 'LIKE', 'BETWEEN', 'ORDER BY', 'GROUP BY',
  'HAVING', 'LIMIT', 'OFFSET', 'JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'ON', 'AS', 'DISTINCT', 'COUNT', 'SUM',
  'AVG', 'MIN', 'MAX', 'INSERT INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE FROM', 'CREATE TABLE', 'ALTER TABLE', 'DROP TABLE',
  'CREATE INDEX', 'BEGIN', 'COMMIT', 'ROLLBACK', 'UNION', 'UNION ALL', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'EXISTS', 'WITH',
];

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const flashDecoration = vscode.window.createTextEditorDecorationType({
  backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
});

/** Destaca rapidamente o trecho executado. */
function flash(editor: vscode.TextEditor, range: vscode.Range) {
  editor.setDecorations(flashDecoration, [range]);
  setTimeout(() => editor.setDecorations(flashDecoration, []), 400);
}
