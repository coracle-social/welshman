import sqlite3InitModule from "@sqlite.org/sqlite-wasm"
import type {Database, PreparedStatement} from "@sqlite.org/sqlite-wasm"
import type {SqlValue, SqliteDatabase} from "./engine.js"

/** Adapt a sqlite-wasm database to the engine, preparing each statement once. */
export const wasmDatabase = (db: Database): SqliteDatabase => {
  const statements = new Map<string, PreparedStatement>()

  const prepare = (sql: string, params: SqlValue[]) => {
    let statement = statements.get(sql)

    if (!statement) {
      statement = db.prepare(sql)
      statements.set(sql, statement)
    }

    // sqlite-wasm refuses an empty binding for a statement without parameters
    if (params.length > 0) {
      statement.bind(params)
    }

    return statement
  }

  return {
    exec: sql => {
      db.exec(sql)
    },
    // A statement whose step throws must still be reset, or the next use of it can't bind
    run: (sql, params = []) => {
      const statement = prepare(sql, params)

      try {
        statement.step()
      } finally {
        statement.reset(true)
      }
    },
    all: <T>(sql: string, params: SqlValue[] = []) => {
      const statement = prepare(sql, params)
      const rows: T[] = []

      try {
        while (statement.step()) {
          rows.push(statement.get({}) as T)
        }
      } finally {
        statement.reset(true)
      }

      return rows
    },
    define: (name, f) => {
      db.createFunction(name, {
        xFunc: (_context, value) => f(value as SqlValue),
        arity: 1,
        deterministic: true,
      })
    },
  }
}

/** Open `name` in OPFS through its own SAH pool, so tabs can lead different databases at once. */
export const openWasmDatabase = async (name: string) => {
  const sqlite3 = await sqlite3InitModule()
  const pool = await sqlite3.installOpfsSAHPoolVfs({name: `welshman-${name}`})
  const db = new pool.OpfsSAHPoolDb(`/${name}.sqlite3`)

  db.exec("PRAGMA journal_mode = TRUNCATE; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY")

  return wasmDatabase(db)
}
