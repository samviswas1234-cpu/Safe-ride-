// In-memory stand-in for the parts of supabase-js used by the edge functions.
type Row = Record<string, unknown>;
type Filter = { op: "eq" | "is" | "gt" | "gte" | "lt"; col: string; val: unknown };

export const db: { users: Record<string, { id: string; email: string }>; tables: Record<string, Row[]> } = {
  users: {},
  tables: {},
};

function match(row: Row, f: Filter) {
  const v = row[f.col];
  switch (f.op) {
    case "eq": return v === f.val;
    case "is": return v === f.val || (f.val === null && v == null);
    case "gt": return v != null && String(v) > String(f.val);
    case "gte": return v != null && String(v) >= String(f.val);
    case "lt": return v != null && String(v) < String(f.val);
  }
}

class Query {
  private filters: Filter[] = [];
  private mode: "select" | "update" | "insert" | "upsert" | "delete" = "select";
  private patch: Row = {};
  private conflict = "";
  private countHead = false;
  private single = false;
  private returning = false;
  constructor(private table: string) {}
  maybeSingle() { this.single = true; return this; }
  select(_cols?: string, opts?: { count?: string; head?: boolean }) {
    if (opts?.head) this.countHead = true;
    this.returning = true;
    return this;
  }
  insert(row: Row) { this.mode = "insert"; this.patch = row; return this; }
  upsert(row: Row, opts: { onConflict: string }) { this.mode = "upsert"; this.patch = row; this.conflict = opts.onConflict; return this; }
  update(patch: Row) { this.mode = "update"; this.patch = patch; return this; }
  delete() { this.mode = "delete"; return this; }
  eq(col: string, val: unknown) { this.filters.push({ op: "eq", col, val }); return this; }
  is(col: string, val: unknown) { this.filters.push({ op: "is", col, val }); return this; }
  gt(col: string, val: unknown) { this.filters.push({ op: "gt", col, val }); return this; }
  gte(col: string, val: unknown) { this.filters.push({ op: "gte", col, val }); return this; }
  lt(col: string, val: unknown) { this.filters.push({ op: "lt", col, val }); return this; }

  private run() {
    const rows = (db.tables[this.table] ??= []);
    if (this.mode === "insert") {
      rows.push({ id: rows.length + 1, attempted_at: new Date().toISOString(), ...this.patch });
      return { data: null, error: null };
    }
    if (this.mode === "upsert") {
      const existing = rows.find((r) => r[this.conflict] === this.patch[this.conflict]);
      if (existing) Object.assign(existing, this.patch); else rows.push({ ...this.patch });
      return { data: null, error: null };
    }
    const hit = rows.filter((r) => this.filters.every((f) => match(r, f)));
    if (this.mode === "delete") {
      db.tables[this.table] = rows.filter((r) => !hit.includes(r));
      return { data: null, error: null };
    }
    if (this.mode === "update") {
      hit.forEach((r) => Object.assign(r, this.patch));
      if (!this.returning) return { data: null, error: null };
      const out = hit.map((r) => ({ ...r }));
      return { data: this.single ? (out[0] ?? null) : out, error: null };
    }
    if (this.countHead) return { data: null, count: hit.length, error: null };
    return { data: this.single ? (hit[0] ?? null) : hit, error: null };
  }
  then<T>(res: (v: unknown) => T, rej?: (e: unknown) => T) {
    return Promise.resolve(this.run()).then(res, rej);
  }
}

export function createClient(_url: string, _key: string, _opts?: unknown) {
  return {
    auth: {
      getUser: (jwt: string) =>
        Promise.resolve(
          db.users[jwt]
            ? { data: { user: db.users[jwt] }, error: null }
            : { data: { user: null }, error: { message: "invalid JWT" } },
        ),
    },
    from: (table: string) => new Query(table),
  };
}
