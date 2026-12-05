import { ConnectionConfig, Driver, DriverOptions } from '../types';
import { MongoDriver } from './mongodb';
import { MssqlDriver } from './mssql';
import { MysqlDriver } from './mysql';
import { PostgresDriver } from './postgres';
import { RedisDriver } from './redis';
import { SqliteDriver } from './sqlite';

export function createDriver(cfg: ConnectionConfig, password: string | undefined, opts: DriverOptions): Driver {
  switch (cfg.type) {
    case 'mysql':
    case 'mariadb':
      return new MysqlDriver(cfg, password);
    case 'postgres':
      return new PostgresDriver(cfg, password);
    case 'mssql':
      return new MssqlDriver(cfg, password);
    case 'sqlite':
      return new SqliteDriver(cfg, opts);
    case 'mongodb':
      return new MongoDriver(cfg, password);
    case 'redis':
      return new RedisDriver(cfg, password);
    default:
      throw new Error(`Tipo de banco não suportado: ${(cfg as ConnectionConfig).type}`);
  }
}
