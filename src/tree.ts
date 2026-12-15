import * as vscode from 'vscode';
import { describeError } from './drivers/util';
import { ConnectionManager } from './connectionManager';
import { ConnectionStore } from './connectionStore';
import { DB_TYPES, NodeData, StoredConnection } from './types';

export type TreeElement =
  | { type: 'group'; label: string; scope: 'project' | 'global'; group: string }
  | { type: 'conn'; conn: StoredConnection }
  | { type: 'node'; conn: StoredConnection; data: NodeData; parentKey: string }
  | { type: 'message'; label: string; icon: string };

const TYPE_COLORS: Record<string, string> = {
  mysql: 'charts.blue',
  mariadb: 'charts.orange',
  postgres: 'charts.purple',
  mssql: 'charts.red',
  sqlite: 'charts.green',
  mongodb: 'charts.green',
  redis: 'charts.red',
};

export class DatabaseTree implements vscode.TreeDataProvider<TreeElement> {
  private readonly emitter = new vscode.EventEmitter<TreeElement | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private store: ConnectionStore, private manager: ConnectionManager) {
    store.onDidChange(() => this.refresh());
    manager.onDidChangeState(() => this.refresh());
  }

  refresh(el?: TreeElement) {
    this.emitter.fire(el);
  }

  getTreeItem(el: TreeElement): vscode.TreeItem {
    switch (el.type) {
      case 'group': {
        const item = new vscode.TreeItem(el.label, vscode.TreeItemCollapsibleState.Expanded);
        item.id = `group:${el.scope}:${el.label}`;
        item.iconPath = new vscode.ThemeIcon(el.scope === 'global' ? 'globe' : 'folder');
        item.contextValue = 'group';
        return item;
      }
      case 'conn': {
        const c = el.conn;
        const connected = this.manager.isConnected(c.id);
        const item = new vscode.TreeItem(c.name, vscode.TreeItemCollapsibleState.Collapsed);
        item.id = `conn:${c.id}`;
        const typeLabel = DB_TYPES.find((t) => t.type === c.type)?.label ?? c.type;
        const where = c.type === 'sqlite' ? c.file : c.url ? c.url.replace(/\/\/[^@/]*@/, '//***@') : `${c.host ?? 'localhost'}${c.port ? ':' + c.port : ''}`;
        item.description = `${typeLabel}${c.folderName && (vscode.workspace.workspaceFolders?.length ?? 0) > 1 ? ` · ${c.folderName}` : ''}`;
        item.tooltip = new vscode.MarkdownString(
          `**${c.name}** (${typeLabel})\n\n${where ?? ''}${c.database ? `\n\nbanco: \`${c.database}\`` : ''}\n\n${c.scope === 'project' ? 'Conexão do projeto (.vscode/database.json)' : 'Conexão global'}${connected ? '\n\n✅ conectado' : ''}`,
        );
        item.iconPath = new vscode.ThemeIcon(connected ? 'database' : 'circle-outline', new vscode.ThemeColor(c.color || TYPE_COLORS[c.type] || 'foreground'));
        item.contextValue = connected ? 'conn.on' : 'conn.off';
        return item;
      }
      case 'node': {
        const d = el.data;
        const item = new vscode.TreeItem(d.label, d.expandable ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
        item.id = `${el.parentKey}/${d.kind}:${d.label}`;
        item.description = d.description;
        item.tooltip = d.tooltip;
        item.iconPath = d.icon ? new vscode.ThemeIcon(d.icon) : undefined;
        item.contextValue = `node.${d.kind}${d.openable ? '.openable' : ''}`;
        // Chaves do Redis e outros nós-folha abríveis: um clique mostra o conteúdo.
        if (d.openable && !d.expandable) item.command = { command: 'bancada.openData', title: 'Ver dados', arguments: [el] };
        return item;
      }
      case 'message': {
        const item = new vscode.TreeItem(el.label, vscode.TreeItemCollapsibleState.None);
        item.iconPath = new vscode.ThemeIcon(el.icon);
        item.tooltip = el.label;
        return item;
      }
    }
  }

  async getChildren(el?: TreeElement): Promise<TreeElement[]> {
    if (!el) return this.roots();
    if (el.type === 'group') {
      return this.store
        .all()
        .filter((c) => c.scope === el.scope && (c.group || '') === el.group)
        .map((conn) => ({ type: 'conn', conn }));
    }
    if (el.type === 'message') return [];
    const conn = el.conn;
    try {
      const driver = await this.manager.get(conn);
      const parent = el.type === 'node' ? el.data : undefined;
      const parentKey = el.type === 'node' ? `${el.parentKey}/${el.data.kind}:${el.data.label}` : `conn:${conn.id}`;
      const nodes = await driver.children(parent);
      if (!nodes.length) return [{ type: 'message', label: 'vazio', icon: 'dash' }];
      return nodes.map((data) => ({ type: 'node', conn, data, parentKey }));
    } catch (e) {
      return [{ type: 'message', label: `Erro: ${describeError(e).split("\n")[0]}`, icon: 'error' }];
    }
  }

  private roots(): TreeElement[] {
    const all = this.store.all();
    const project = all.filter((c) => c.scope === 'project');
    const global = all.filter((c) => c.scope === 'global');
    // Sem conexões globais nem grupos: mostra as conexões do projeto direto na raiz.
    const hasGroups = all.some((c) => c.group);
    if (!global.length && !hasGroups) return project.map((conn) => ({ type: 'conn', conn }));
    const out: TreeElement[] = [];
    for (const [scope, list] of [['project', project], ['global', global]] as const) {
      if (!list.length) continue;
      const groups = [...new Set(list.map((c) => c.group || ''))].sort();
      for (const g of groups) out.push({ type: 'group', scope, group: g, label: g ? `${g} (${GROUP_LABEL[scope].toLowerCase()})` : GROUP_LABEL[scope] });
    }
    return out;
  }
}

const GROUP_LABEL = { project: 'Projeto', global: 'Global' } as const;
