import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

/** Real SQLite statements/transactions behind the small D1 interface used by this app. */
export function createDatabase() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys=ON');
  for (const file of readdirSync(resolve('migrations')).filter((name) => name.endsWith('.sql')).sort()) sqlite.exec(readFileSync(resolve('migrations', file), 'utf8'));
  const statement = (sql, values = []) => ({
    bind(...args) { return statement(sql, args); },
    async first(column) { const row = sqlite.prepare(sql).get(...values) ?? null; return column ? row?.[column] ?? null : row; },
    async all() { return { results: sqlite.prepare(sql).all(...values), success: true }; },
    async run() { const result = sqlite.prepare(sql).run(...values); return { success: true, meta: { changes: Number(result.changes) } }; },
    _sql: sql, _values: values,
  });
  return {
    sqlite,
    prepare: statement,
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const result = statements.map((s) => {
          const query = sqlite.prepare(s._sql);
          if (query.columns().length) return { results: query.all(...s._values), success: true };
          const r = query.run(...s._values); return { success: true, results: [], meta: { changes: Number(r.changes) } };
        });
        sqlite.exec('COMMIT'); return result;
      } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
    },
  };
}
