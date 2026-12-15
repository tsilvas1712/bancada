# Changelog

## 0.1.2

- Redis: a `nil` reply shows a single `NULL` row again (reverts the 0.1.1 change)

## 0.1.1

- Connection errors now show the target, error code and a hint (no more empty "Bancada:" messages)
- With a default database set, MySQL, SQL Server and MongoDB list only that database
- Redis: a `nil` reply returns 0 rows instead of a fake `NULL` row

## 0.1.0

First release.

- MySQL, MariaDB, PostgreSQL, SQL Server, SQLite, MongoDB and Redis
- Per-project connections (`.vscode/database.json`) and global connections; passwords in the OS keychain
- Connection detection from `.env` files
- Database explorer, consoles with `Ctrl+Enter`, SQL autocomplete
- Results grid with sorting, filtering, paging and CSV/JSON export
- Works with Remote – WSL, SSH and Dev Containers
