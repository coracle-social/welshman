import {Emitter, defer, noop} from "@welshman/lib"
import type {Deferred, Maybe} from "@welshman/lib"
import {verifiedSymbol} from "@welshman/util"
import type {Filter, TrustedEvent} from "@welshman/util"
import {Tracker} from "../../../tracker.js"
import {DeleteIndex, observeRepository} from "../../core.js"
import type {Repository, ObserveOptions, QueryOptions, CountTagsOptions} from "../../core.js"
import type {Unsubscriber} from "../../../svelte.js"
import type {QueryResult, StoredEvent, WriteOp, WriteResult} from "./engine.js"
import type {SqliteChange, SqliteConnection, SqliteExtension, SqliteRpc} from "./protocol.js"

export type SqliteRepositoryOptions<M extends SqliteExtension = Record<never, never>> = {
  connection: SqliteConnection<M>
  // How long writes collect before going to the database together, in milliseconds
  batchDelay?: number
}

const onWriteError = (error: unknown) => console.error("Failed to write to sqlite", error)

const parseEvent = ({json, verified}: StoredEvent) => {
  const event: TrustedEvent = JSON.parse(json)

  if (verified) {
    event[verifiedSymbol] = true
  }

  return event
}

// The events a write publishes, re-marked verified since one from another tab lost the symbol
const getPublished = (ops: WriteOp[]) => {
  const published = new Map<string, TrustedEvent>()

  for (const op of ops) {
    if (op[0] === "publish") {
      const [, event, verified] = op

      if (verified) {
        event[verifiedSymbol] = true
      }

      published.set(event.id, event)
    }
  }

  return published
}

/** A `Repository` over a `SqliteEngine` connection, which is usually to a worker shared by tabs. */
export class SqliteRepository<M extends SqliteExtension = Record<never, never>>
  extends Emitter
  implements Repository
{
  // Provenance only for the events that have passed through this repository
  tracker = new Tracker()
  deletes = new DeleteIndex()

  /** Open a repository once it holds the deletes that `isDeleted` answers from. */
  static open = async <M extends SqliteExtension = Record<never, never>>(
    options: SqliteRepositoryOptions<M>,
  ) => {
    const repository = new SqliteRepository(options)

    try {
      await repository.start()
    } catch (error) {
      // Nobody else holds the repository to let go of its connection
      await repository.close()

      throw error
    }

    return repository
  }

  // The engine's slice of the connection, which is all the repository itself calls
  private rpc: SqliteRpc
  private writes: [WriteOp, Deferred<boolean>][] = []
  private timeout: Maybe<ReturnType<typeof setTimeout>>
  // Writes sent and not yet reported
  private sending = new Set<Promise<void>>()
  // Set while applying another connection's tracking, which that connection already wrote
  private mirroring = false
  private unsubscribe: Unsubscriber

  private constructor(readonly options: SqliteRepositoryOptions<M>) {
    super()

    this.rpc = options.connection.call as SqliteRpc

    this.setMaxListeners(1000)

    // A failed write is logged when it fails, and nothing waits on provenance
    this.tracker.on("add", (id: string, url: string) => {
      if (!this.mirroring) {
        this.enqueue(["track", id, url]).catch(noop)
      }
    })

    this.tracker.on("remove", (id: string, url: string) => {
      if (!this.mirroring) {
        this.enqueue(["untrack", id, url]).catch(noop)
      }
    })

    this.unsubscribe = options.connection.subscribe(this.receiveChange)
  }

  // Repository

  query = async (filters: Filter[], {signal, ...options}: QueryOptions = {}) => {
    const result = await this.read(signal, () => this.rpc("query", filters, options))

    return this.receive(result)
  }

  count = (filters: Filter[], {signal, ...options}: QueryOptions = {}) =>
    this.read(signal, () => this.rpc("count", filters, options))

  countTags = async (name: string, {signal}: CountTagsOptions = {}) => {
    const counts = await this.read(signal, () => this.rpc("countTags", name))

    return new Map(counts)
  }

  getEvent = async (idOrAddress: string) => {
    const result = await this.read(undefined, () => this.rpc("getEvent", idOrAddress))
    const [event] = this.receive(result)

    return event
  }

  isDeleted = (event: TrustedEvent) => this.deletes.isDeleted(event)

  observe = (options: ObserveOptions) => observeRepository(this, options)

  publish = (event: TrustedEvent) =>
    this.enqueue(["publish", event, event[verifiedSymbol] === true])

  removeEvent = async (idOrAddress: string) => {
    await this.enqueue(["remove", idOrAddress])
  }

  pendingWrites = () => {
    const writes = [...this.sending, ...this.writes.map(([, deferred]) => deferred)]

    return writes.length > 0 ? Promise.allSettled(writes).then(noop) : undefined
  }

  clear = async () => {
    this.flush()

    await this.rpc("clear")

    this.forget()
  }

  // Beyond Repository

  /** Drop every event matching `filters`, with nothing restored in its place. */
  evict = async (filters: Filter[]) => {
    this.flush()

    const result = await this.rpc("evict", filters)

    this.apply(result, new Map())
  }

  /** Call a method the worker serves, once the writes waiting to go have gone, so it sees them. */
  call: SqliteRpc<M> = (method, ...args) => {
    this.flush()

    return this.options.connection.call(method, ...args)
  }

  /** Send the writes still waiting, then let go of the connection. */
  close = async () => {
    this.flush()

    await this.pendingWrites()

    this.unsubscribe()
    this.options.connection.close()
  }

  // Utilities

  private start = async () => {
    const pruned = await this.rpc("prune")

    this.apply(pruned, new Map())

    const deletes = await this.rpc("getDeletes")

    // Changes that reached the index before this answer are in it already
    this.deletes.clear()

    for (const [key, record] of deletes) {
      this.deletes.add(record, key)
    }
  }

  // Flush so the read sees prior writes, checking the signal here since it can't reach the worker
  private read = async <T>(signal: Maybe<AbortSignal>, f: () => Promise<T>) => {
    signal?.throwIfAborted()
    this.flush()

    const result = await f()

    signal?.throwIfAborted()

    return result
  }

  private enqueue = (op: WriteOp) => {
    const deferred = defer<boolean>()

    this.writes.push([op, deferred])
    this.timeout ??= setTimeout(this.flush, this.options.batchDelay ?? 10)

    return deferred
  }

  // Sends whatever writes are waiting, so anything sent after sees them
  private flush = () => {
    if (this.timeout) {
      clearTimeout(this.timeout)
      this.timeout = undefined
    }

    if (this.writes.length > 0) {
      const writes = this.writes.splice(0)
      const ops = writes.map(([op]) => op)
      const published = getPublished(ops)

      const sent: Promise<void> = this.rpc("write", ops).then(
        result => {
          const added = this.apply(result, published)

          for (const [op, deferred] of writes) {
            deferred.resolve(op[0] === "publish" && added.has(op[1].id))
          }
        },
        error => {
          onWriteError(error)

          for (const [, deferred] of writes) {
            deferred.reject(error)
          }
        },
      )

      this.sending.add(sent)
      sent.finally(() => this.sending.delete(sent))
    }
  }

  // Mirror what a write did to the deletes, and report it to subscribers with its provenance
  private apply = (result: WriteResult, published: Map<string, TrustedEvent>) => {
    for (const change of result.deletes) {
      if (change[0] === "add") {
        this.deletes.add(change[2], change[1])
      } else {
        this.deletes.withdraw(change[1])
      }
    }

    this.hydrate(result.relays)

    const added = new Set(result.added)
    const events = [
      ...result.added.flatMap(id => published.get(id) ?? []),
      ...result.restored.map(parseEvent),
    ]

    if (events.length > 0 || result.removed.length > 0) {
      this.emit("update", {added: events, removed: new Set(result.removed)})
    }

    return added
  }

  // Forget what the database no longer holds
  private forget = () => {
    this.deletes.clear()
    this.tracker.clear()
    this.emit("clear")
  }

  private hydrate = (relays: QueryResult["relays"]) => {
    for (const [id, urls] of relays) {
      this.tracker.hydrate(id, urls)
    }
  }

  private mirror = (f: () => void) => {
    this.mirroring = true

    try {
      f()
    } finally {
      this.mirroring = false
    }
  }

  private receive = ({events, relays}: QueryResult) => {
    this.hydrate(relays)

    return events.map(parseEvent)
  }

  // A change committed through another connection, reported here as if it were this one's
  private receiveChange = (change: SqliteChange) => {
    if (change.type === "clear") {
      this.forget()
    } else {
      const {ops, result} = change

      this.mirror(() => {
        for (const op of ops) {
          if (op[0] === "track") {
            this.tracker.addRelay(op[1], op[2])
          }

          if (op[0] === "untrack") {
            this.tracker.removeRelay(op[1], op[2])
          }
        }
      })

      this.apply(result, getPublished(ops))
    }
  }
}
