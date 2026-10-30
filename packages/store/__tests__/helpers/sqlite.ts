import {DatabaseSync} from "node:sqlite"
import type {StatementSync} from "node:sqlite"
import {SqliteEngine, SqliteRepository, createSqliteHandler} from "../../src"
import type {
  ExtendSqlite,
  SqlValue,
  SqliteChange,
  SqliteConnection,
  SqliteDatabase,
  SqliteExtension,
  SqliteRpc,
} from "../../src"

/** Adapt node's built-in sqlite to the engine, as the wasm adapter does in a browser. */
export const nodeDatabase = (db = new DatabaseSync(":memory:")): SqliteDatabase => {
  const statements = new Map<string, StatementSync>()

  const prepare = (sql: string) => {
    let statement = statements.get(sql)

    if (!statement) {
      statement = db.prepare(sql)
      statements.set(sql, statement)
    }

    return statement
  }

  return {
    exec: sql => db.exec(sql),
    run: (sql, params: SqlValue[] = []) => {
      prepare(sql).run(...params)
    },
    all: <T>(sql: string, params: SqlValue[] = []) => prepare(sql).all(...params) as T[],
    define: (name, f) =>
      db.function(name, {deterministic: true}, f as (value: unknown) => SqlValue),
  }
}

export const makeEngine = () => {
  const engine = new SqliteEngine(nodeDatabase())

  engine.migrate()

  return engine
}

// Each engine's open connections, so a change committed through one reaches the others
const connectionsByEngine = new WeakMap<SqliteEngine, Set<(change: SqliteChange) => void>>()

/** Connects to an engine in-process, answering a turn later with clones, as a worker does. */
export const engineConnection = <M extends SqliteExtension = Record<never, never>>(
  engine = makeEngine(),
  extend?: ExtendSqlite<M>,
): SqliteConnection<M> => {
  const handle = createSqliteHandler(engine, extend)
  const listeners = new Set<(change: SqliteChange) => void>()
  const peers = connectionsByEngine.get(engine) ?? new Set()

  connectionsByEngine.set(engine, peers)

  const notify = (change: SqliteChange) => {
    for (const listener of listeners) {
      listener(structuredClone(change))
    }
  }

  peers.add(notify)

  const call = ((method: string, ...args: unknown[]) =>
    new Promise<unknown>((resolve, reject) =>
      setTimeout(() => {
        const {response, change} = handle({id: "", method, args: structuredClone(args)})

        if (change) {
          for (const peer of peers) {
            if (peer !== notify) {
              peer(change)
            }
          }
        }

        if ("error" in response) {
          reject(new Error(response.error))
        } else {
          resolve(structuredClone(response.result))
        }
      }),
    )) as SqliteRpc<M>

  return {
    call,
    subscribe: listener => {
      listeners.add(listener)

      return () => {
        listeners.delete(listener)
      }
    },
    close: () => {
      peers.delete(notify)
    },
  }
}

/** A connection whose calls also go to `spy`, by method name. */
export const spyConnection = <M extends SqliteExtension = Record<never, never>>(
  connection: SqliteConnection<M>,
  spy: (method: string) => void,
): SqliteConnection<M> => ({
  ...connection,
  call: ((method: string, ...args: unknown[]) => {
    spy(method)

    return (connection.call as (method: string, ...args: unknown[]) => Promise<unknown>)(
      method,
      ...args,
    )
  }) as SqliteRpc<M>,
})

export const makeSqliteRepository = (engine = makeEngine()) =>
  SqliteRepository.open({connection: engineConnection(engine), batchDelay: 0})
