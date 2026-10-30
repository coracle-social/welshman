import type {Maybe} from "@welshman/lib"
import type {Unsubscriber} from "../../../svelte.js"
import type {SqliteDatabase, SqliteEngine, WriteOp, WriteResult} from "./engine.js"

/** The engine methods a worker serves, by name, so nothing else on the engine can be called. */
export const SQLITE_ENGINE_METHODS = [
  "query",
  "count",
  "countTags",
  "getEvent",
  "getDeletes",
  "write",
  "evict",
  "prune",
  "clear",
] as const

export type SqliteMethods = Pick<SqliteEngine, (typeof SQLITE_ENGINE_METHODS)[number]>

/** Methods an app serves from the worker alongside the engine's, over the same database. */
export type SqliteExtension = Record<string, (...args: any[]) => unknown>

/** Builds an app's methods after the engine migrates, so its schema can refer to the engine's. */
export type ExtendSqlite<M extends SqliteExtension> = (
  db: SqliteDatabase,
  engine: SqliteEngine,
) => M

/** The engine's methods and an extension's, which can't shadow them. */
export type SqliteServed<M extends SqliteExtension> = SqliteMethods & Omit<M, keyof SqliteMethods>

/** Calls a method wherever the database lives, in the order calls are made. */
export type SqliteRpc<M extends SqliteExtension = Record<never, never>> = <
  K extends keyof SqliteServed<M> & string,
>(
  method: K,
  ...args: Parameters<SqliteServed<M>[K]>
) => Promise<ReturnType<SqliteServed<M>[K]>>

/** A change a call committed to the database's events, which other connections hear about. */
export type SqliteChange = {type: "write"; ops: WriteOp[]; result: WriteResult} | {type: "clear"}

/** Calls the database in order, and hears other connections' changes in the order committed. */
export type SqliteConnection<M extends SqliteExtension = Record<never, never>> = {
  call: SqliteRpc<M>
  subscribe: (listener: (change: SqliteChange) => void) => Unsubscriber
  close: () => void
}

export type SqliteRequest = {
  id: string
  method: string
  args: unknown[]
}

export type SqliteResponse = {id: string; result: unknown} | {id: string; error: string}

/** A worker's answer to a request, with the change it committed, if any. */
export type SqliteReply = {
  response: SqliteResponse
  change?: SqliteChange
}

/** Sent to a worker first, naming the database it serves. */
export type SqliteOpen = {
  type: "open"
  name: string
}

// The change an engine method commits, if it's one that changes the events
const getChange = (method: string, args: unknown[], result: unknown) => {
  let change: Maybe<SqliteChange>

  switch (method) {
    case "write":
      change = {type: "write", ops: args[0] as WriteOp[], result: result as WriteResult}
      break
    case "evict":
    case "prune":
      change = {type: "write", ops: [], result: result as WriteResult}
      break
    case "clear":
      change = {type: "clear"}
      break
  }

  return change
}

/** Migrates the engine, then answers requests for its methods and the extension's. */
export const createSqliteHandler = <M extends SqliteExtension>(
  engine: SqliteEngine,
  extend?: ExtendSqlite<M>,
) => {
  engine.migrate()

  const methods = new Map<string, (...args: unknown[]) => unknown>(
    Object.entries(extend?.(engine.db, engine) ?? {}),
  )

  for (const method of SQLITE_ENGINE_METHODS) {
    methods.set(method, engine[method] as (...args: unknown[]) => unknown)
  }

  return ({id, method, args}: SqliteRequest): SqliteReply => {
    const f = methods.get(method)
    let reply: SqliteReply

    try {
      if (!f) throw new Error(`Unknown sqlite method ${method}`)

      const result = f(...args)

      reply = {response: {id, result}, change: getChange(method, args, result)}
    } catch (e) {
      reply = {response: {id, error: String(e)}}
    }

    return reply
  }
}
