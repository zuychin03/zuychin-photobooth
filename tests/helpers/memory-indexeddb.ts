// The parts of IndexedDB this app's stores use, kept in memory: string keys at `key`, ranges, indexes, cursors, and an abort that puts everything back.
type Row = Record<string, unknown> & { key: string };
interface Table { rows: Map<string, Row>; indexes: Set<string> }
type Where = string | { lower: string; upper: string } | undefined;

class Transaction {
  oncomplete: (() => void) | null = null; onabort: (() => void) | null = null; error = null;
  private waiting: (() => void)[] = []; private over = false; private before = new Map<Table, Map<string, Row>>();
  constructor(private readonly tables: Map<string, Table>, private readonly finished: () => void) {}
  begin() { for (const table of this.tables.values()) this.before.set(table, new Map(table.rows)); this.next(); }
  private next() {
    setImmediate(() => {
      if (this.over) return;
      const work = this.waiting.shift(); if (work) { work(); this.next(); return; }
      this.over = true; this.finished(); this.oncomplete?.();
    });
  }
  private ask(work: () => unknown, request: { result?: unknown; onsuccess?: () => void } = {}) {
    if (this.over) throw new DOMException("The transaction is over", "TransactionInactiveError");
    this.waiting.push(() => { request.result = work(); request.onsuccess?.(); }); return request;
  }
  abort() {
    if (this.over) throw new DOMException("The transaction is over", "InvalidStateError");
    this.over = true; for (const [table, rows] of this.before) table.rows = rows; this.finished(); setImmediate(() => this.onabort?.());
  }
  objectStore(name: string) {
    const table = this.tables.get(name)!, matches = (value: string, where: Where) => where === undefined || (typeof where === "string" ? value === where : value >= where.lower && value <= where.upper);
    const reader = (field: string) => {
      const find = (where: Where) => [...table.rows.values()].filter(row => matches(String(row[field]), where)).sort((a, b) => a.key < b.key ? -1 : 1).map(row => structuredClone(row));
      return {
        get: (where: Where) => this.ask(() => find(where)[0]), getAll: (where?: Where) => this.ask(() => find(where)), count: (where?: Where) => this.ask(() => find(where).length),
        openCursor: (where?: Where) => {
          let rows: Row[] | null = null, at = 0; const request = {};
          const step = () => this.ask(() => { const row = (rows ??= find(where))[at++]; return row ? { key: row.key, value: row, delete: () => this.ask(() => table.rows.delete(row.key)), continue: step } : null; }, request);
          return step();
        },
      };
    };
    const put = (row: Row) => { const saved = structuredClone(row); return this.ask(() => { table.rows.set(saved.key, saved); }); };
    return { ...reader("key"), index: reader, put, add: put, delete: (key: string) => this.ask(() => table.rows.delete(key)), indexNames: { contains: (index: string) => table.indexes.has(index) }, createIndex: (index: string) => table.indexes.add(index) };
  }
}

export function memoryIndexedDB(): IDBFactory {
  Object.assign(globalThis, { IDBKeyRange: { bound: (lower: string, upper: string) => ({ lower, upper }) } });
  const databases = new Map<string, { tables: Map<string, Table>; last: Promise<void> }>();
  return { open: (name: string) => {
    const known = databases.get(name), database = known ?? { tables: new Map<string, Table>(), last: Promise.resolve() }; databases.set(name, database);
    const { tables } = database, request: Record<string, unknown> & { onupgradeneeded?: () => void; onsuccess?: () => void } = {};
    const store = (table: string) => new Transaction(tables, () => {}).objectStore(table);
    setImmediate(() => {
      request.result = {
        objectStoreNames: { contains: (table: string) => tables.has(table) }, createObjectStore: (table: string) => { tables.set(table, { rows: new Map(), indexes: new Set() }); return store(table); }, close() {},
        transaction: (names: string | string[]) => {
          let finished!: () => void; const before = database.last; database.last = new Promise(resolve => { finished = resolve; });
          const transaction = new Transaction(new Map([names].flat().map(table => [table, tables.get(table)!])), finished); void before.then(() => transaction.begin()); return transaction;
        },
      };
      request.transaction = { objectStore: store }; if (!known) request.onupgradeneeded?.(); request.onsuccess?.();
    });
    return request;
  } } as unknown as IDBFactory;
}
