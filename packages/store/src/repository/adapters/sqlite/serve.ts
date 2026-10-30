import {sleep} from "@welshman/lib"
import {SqliteEngine} from "./engine.js"
import {createSqliteHandler} from "./protocol.js"
import type {
  ExtendSqlite,
  SqliteExtension,
  SqliteOpen,
  SqliteReply,
  SqliteRequest,
} from "./protocol.js"
import {openWasmDatabase} from "./wasm.js"

// A worker without OPFS sync access handles can't open the database however long it waits
const canOpen = () =>
  typeof FileSystemFileHandle !== "undefined" &&
  "createSyncAccessHandle" in FileSystemFileHandle.prototype

// The tab that led before may not have let go of the database yet
const open = async (name: string) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await openWasmDatabase(name)
    } catch (e) {
      if (attempt >= 10 || !canOpen()) throw e

      await sleep(100 * 2 ** Math.min(attempt, 5))
    }
  }
}

/** Serves `connectSqlite` from a dedicated worker, with `extend`'s methods over the database. */
export const serveSqlite = <M extends SqliteExtension>(extend?: ExtendSqlite<M>) => {
  let handle: Promise<ReturnType<typeof createSqliteHandler>> | undefined

  self.onmessage = async ({data}: MessageEvent<SqliteOpen | SqliteRequest>) => {
    if ("type" in data) {
      handle = open(data.name).then(db => createSqliteHandler(new SqliteEngine(db), extend))
    } else if (handle) {
      try {
        const respond = await handle

        self.postMessage(respond(data))
      } catch (e) {
        self.postMessage({response: {id: data.id, error: String(e)}} satisfies SqliteReply)
      }
    }
  }
}
