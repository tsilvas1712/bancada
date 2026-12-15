import * as path from 'path';
import { describeError } from './drivers/util';
import * as vscode from 'vscode';
import { ConnectionStore } from './connectionStore';
import { createDriver } from './drivers';
import { Driver, StoredConnection } from './types';

const AUTH_ERROR = /auth|password|senha|access denied|login failed|NOAUTH|WRONGPASS|SCRAM/i;

/** Mantém os drivers conectados em memória (um por conexão). */
export class ConnectionManager implements vscode.Disposable {
  private drivers = new Map<string, Driver>();
  private pending = new Map<string, Promise<Driver>>();
  private readonly emitter = new vscode.EventEmitter<string>();
  /** Dispara com o id da conexão que conectou/desconectou. */
  readonly onDidChangeState = this.emitter.event;

  constructor(private store: ConnectionStore, private assetsDir: string) {}

  isConnected(id: string) {
    return this.drivers.has(id);
  }

  /** Devolve o driver conectado, conectando (e pedindo senha) se preciso. */
  async get(conn: StoredConnection): Promise<Driver> {
    const existing = this.drivers.get(conn.id);
    if (existing) return existing;
    let p = this.pending.get(conn.id);
    if (!p) {
      p = this.open(conn).finally(() => this.pending.delete(conn.id));
      this.pending.set(conn.id, p);
    }
    return p;
  }

  private async open(conn: StoredConnection): Promise<Driver> {
    let password = await this.store.getPassword(conn.id);
    if (password === undefined && conn.savePassword === false && conn.type !== 'sqlite') {
      password = await askPassword(conn);
    }
    return vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `Conectando a ${conn.name}…` },
      async () => {
        try {
          return await this.tryOpen(conn, password);
        } catch (e) {
          // Senha ausente ou errada (ex.: database.json vindo de um colega): pede e tenta de novo.
          if (conn.type === 'sqlite' || !AUTH_ERROR.test(describeError(e))) throw e;
          const typed = await askPassword(conn, describeError(e));
          if (typed === undefined) throw e;
          const driver = await this.tryOpen(conn, typed);
          if (conn.savePassword !== false) await this.store.setPassword(conn.id, typed);
          return driver;
        }
      },
    );
  }

  private async tryOpen(conn: StoredConnection, password: string | undefined) {
    const baseDir = conn.folder ? vscode.Uri.parse(conn.folder).fsPath : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const driver = createDriver(conn, password, { assetsDir: this.assetsDir, baseDir });
    try {
      await driver.connect();
    } catch (e) {
      await driver.close().catch(() => undefined);
      throw e;
    }
    this.drivers.set(conn.id, driver);
    this.emitter.fire(conn.id);
    return driver;
  }

  /** Testa a conexão sem guardar o driver. */
  async test(conn: StoredConnection, password?: string) {
    const baseDir = conn.folder ? vscode.Uri.parse(conn.folder).fsPath : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const driver = createDriver(conn, password, { assetsDir: this.assetsDir, baseDir });
    try {
      await driver.connect();
    } finally {
      await driver.close().catch(() => undefined);
    }
  }

  async disconnect(id: string) {
    const d = this.drivers.get(id);
    this.drivers.delete(id);
    if (d) {
      await d.close().catch(() => undefined);
      this.emitter.fire(id);
    }
  }

  dispose() {
    for (const d of this.drivers.values()) d.close().catch(() => undefined);
    this.drivers.clear();
    this.emitter.dispose();
  }
}

async function askPassword(conn: StoredConnection, reason?: string) {
  return vscode.window.showInputBox({
    title: `Senha de ${conn.name}`,
    prompt: reason ? `Falha ao autenticar: ${reason}` : `${conn.user ?? ''}@${conn.host ?? path.basename(conn.file ?? '')}`,
    password: true,
    ignoreFocusOut: true,
  });
}
