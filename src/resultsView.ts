import * as vscode from 'vscode';
import { QueryResult } from './types';

export interface ResultsPayload {
  connection: string;
  results: QueryResult[];
  running?: boolean;
}

/** Grade de resultados no painel inferior (como o DataGrip). */
export class ResultsView implements vscode.WebviewViewProvider {
  static readonly id = 'bancada.results';
  private view?: vscode.WebviewView;
  private last?: ResultsPayload;

  constructor(private extUri: vscode.Uri) {}

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    const media = vscode.Uri.joinPath(this.extUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
    const js = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'results.js'));
    const css = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'results.css'));
    view.webview.html = `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${css}">
</head><body>
<div id="app"><div class="empty">Execute uma consulta (Ctrl+Enter) num console para ver os resultados aqui.</div></div>
<script nonce="${nonce}" src="${js}"></script>
</body></html>`;
    view.webview.onDidReceiveMessage((m) => this.onMessage(m));
    view.onDidChangeVisibility(() => {
      if (view.visible && this.last) this.post(this.last);
    });
    if (this.last) this.post(this.last);
  }

  async show(payload: ResultsPayload) {
    this.last = payload;
    if (!this.view) {
      await vscode.commands.executeCommand(`${ResultsView.id}.focus`);
    } else {
      this.view.show(true);
    }
    this.post(payload);
  }

  private post(payload: ResultsPayload) {
    const pageSize = vscode.workspace.getConfiguration('bancada').get<number>('pageSize', 100);
    this.view?.webview.postMessage({ type: 'results', payload, pageSize });
  }

  private async onMessage(m: { type: string; text?: string; format?: string; name?: string }) {
    if (m.type === 'ready' && this.last) this.post(this.last);
    if (m.type === 'copy' && m.text !== undefined) {
      await vscode.env.clipboard.writeText(m.text);
      vscode.window.setStatusBarMessage('$(check) Copiado', 2000);
    }
    if (m.type === 'save' && m.text !== undefined) {
      const ext = m.format === 'json' ? 'json' : 'csv';
      const uri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(`${(m.name || 'resultado').replace(/[^\w.-]+/g, '_')}.${ext}`),
        filters: ext === 'json' ? { JSON: ['json'] } : { CSV: ['csv'] },
      });
      if (uri) {
        await vscode.workspace.fs.writeFile(uri, Buffer.from(m.text, 'utf8'));
        vscode.window.showInformationMessage(`Resultado salvo em ${uri.fsPath}`);
      }
    }
    if (m.type === 'openValue' && m.text !== undefined) {
      const isJson = /^\s*[[{]/.test(m.text);
      let content = m.text;
      if (isJson) {
        try {
          content = JSON.stringify(JSON.parse(m.text), null, 2);
        } catch {
          // não é JSON válido, mostra como está
        }
      }
      const doc = await vscode.workspace.openTextDocument({ content, language: isJson ? 'json' : 'plaintext' });
      await vscode.window.showTextDocument(doc, { preview: true });
    }
  }
}
