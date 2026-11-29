import { DatabaseSync } from 'node:sqlite';
export function makeSql(path = ':memory:') {
  const db = new DatabaseSync(path);
  const sql = {
    exec(q, ...b) {
      const st = db.prepare(q);
      const rows = /^\s*(select|with|pragma)/i.test(q) ? st.all(...b) : (st.run(...b), []);
      return { toArray: () => rows, one: () => { if (rows.length !== 1) throw new Error('one() needs exactly 1 row'); return rows[0]; }, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const txn = (fn) => { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
  return { sql, txn, db };
}
