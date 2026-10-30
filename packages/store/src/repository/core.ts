import {on, call, pick, pushToMapKey, mapPop, some, spec} from "@welshman/lib"
import type {Maybe} from "@welshman/lib"
import {getAddress, isReplaceable, matchFilters} from "@welshman/util"
import type {Filter, TrustedEvent} from "@welshman/util"
import type {Tracker} from "../tracker.js"
import type {Unsubscriber} from "../svelte.js"

export type RepositoryUpdate = {
  added: TrustedEvent[]
  removed: Set<string>
}

export const mergeRepositoryUpdates = (updates: RepositoryUpdate[]): RepositoryUpdate => {
  const addedById = new Map<string, TrustedEvent>()
  const removed = new Set<string>()

  for (const update of updates) {
    for (const event of update.added) {
      addedById.set(event.id, event)
      removed.delete(event.id)
    }

    for (const id of update.removed) {
      removed.add(id)
      addedById.delete(id)
    }
  }

  return {added: Array.from(addedById.values()), removed}
}

export type QueryOptions = {
  includeDeleted?: boolean
  includeExpired?: boolean
  /** Only events the repository's tracker has seen on this relay, applied before any limit. */
  relay?: string
  /** Rejects the query with the signal's reason if it aborts before the repository answers. */
  signal?: AbortSignal
}

export type CountTagsOptions = Pick<QueryOptions, "signal">

export type RepositoryEvents = {
  update: [RepositoryUpdate]
  clear: []
}

/** Where an app's events live. Reads are async; `tracker` and `isDeleted` are synchronous. */
export interface Repository {
  tracker: Tracker
  query(filters: Filter[], options?: QueryOptions): Promise<TrustedEvent[]>
  count(filters: Filter[], options?: QueryOptions): Promise<number>
  /** How many visible events carry each value of the single-letter tag `name`. */
  countTags(name: string, options?: CountTagsOptions): Promise<Map<string, number>>
  getEvent(idOrAddress: string): Promise<Maybe<TrustedEvent>>
  isDeleted(event: TrustedEvent): boolean
  /** Stores `event`, resolving whether a query would now return it. */
  publish(event: TrustedEvent): Promise<boolean>
  removeEvent(idOrAddress: string): Promise<void>
  /** Settles once every write so far is reported, or is undefined when none is outstanding. */
  pendingWrites(): Maybe<Promise<void>>
  clear(): Promise<void>
  observe(options: ObserveOptions): Unsubscriber
  on<E extends keyof RepositoryEvents>(
    event: E,
    listener: (...args: RepositoryEvents[E]) => void,
  ): unknown
  off<E extends keyof RepositoryEvents>(
    event: E,
    listener: (...args: RepositoryEvents[E]) => void,
  ): unknown
}

export type ObserveOptions = {
  filters: Filter[]
  onUpdate: (update: RepositoryUpdate) => void
  /** Receives the read's events reconciled with changes made meanwhile, and again after a clear. */
  onLoad?: (events: TrustedEvent[]) => void
  /** Receives a read that fails. Without it, the failure is logged. */
  onError?: (error: unknown) => void
  /** Also reports deleted events, and no removals. */
  includeDeleted?: boolean
  /** Only events the tracker has seen on this relay. */
  relay?: string
}

const onReadError = (error: unknown) => console.error("Failed to read from the repository", error)

/** What changed while a read was in flight, which the read's older answer must not undo. */
class InFlight {
  added = new Map<string, TrustedEvent>()
  removed = new Set<string>()

  add = (event: TrustedEvent) => {
    this.added.set(event.id, event)
    this.removed.delete(event.id)
  }

  remove = (id: string) => {
    this.removed.add(id)
    this.added.delete(id)
  }

  unreported = (events: TrustedEvent[]) =>
    events.filter(event => !this.removed.has(event.id) && !this.added.has(event.id))

  settle = (events: TrustedEvent[]) => [...this.added.values(), ...this.unreported(events)]
}

/** Reads the stored events matching `filters`, then reports each change until unsubscribed. */
export const observeRepository = (
  repository: Repository,
  {filters, onUpdate, onLoad, onError = onReadError, includeDeleted, relay}: ObserveOptions,
): Unsubscriber => {
  const matches = (event: TrustedEvent) =>
    matchFilters(filters, event) && (!relay || repository.tracker.hasRelay(event.id, relay))

  let controller = new AbortController()
  let inFlight: Maybe<InFlight>

  // Read what's stored, superseding any read still in flight
  const load = () => {
    const current = new InFlight()

    controller.abort()
    controller = new AbortController()
    inFlight = current

    const {signal} = controller

    repository.query(filters, {includeDeleted, relay, signal}).then(
      events => {
        if (!signal.aborted) {
          inFlight = undefined

          if (onLoad) {
            onLoad(current.settle(events))
          } else {
            const added = current.unreported(events)

            if (added.length > 0) {
              onUpdate({added, removed: new Set()})
            }
          }
        }
      },
      error => {
        if (!signal.aborted) {
          onError(error)
        }
      },
    )
  }

  const unsubscribers = [
    on(repository, "update", ({added, removed}: RepositoryUpdate) => {
      const update = {
        added: added.filter(matches),
        removed: includeDeleted ? new Set<string>() : removed,
      }

      for (const event of update.added) {
        inFlight?.add(event)
      }

      for (const id of update.removed) {
        inFlight?.remove(id)
      }

      if (update.added.length > 0 || update.removed.size > 0) {
        onUpdate(update)
      }
    }),
    // A clear leaves what was read stale, so read again
    on(repository, "clear", load),
  ]

  load()

  return () => {
    controller.abort()
    unsubscribers.forEach(call)
  }
}

export type DeleteRecord = Pick<TrustedEvent, "id" | "pubkey" | "created_at">

/** Who deleted what: each id or address a delete names, and what each delete named. */
export class DeleteIndex {
  deletes = new Map<string, DeleteRecord[]>()
  deletedBy = new Map<string, string[]>()

  add = (event: DeleteRecord, key: string) => {
    pushToMapKey(this.deletes, key, pick(["id", "pubkey", "created_at"], event))
    pushToMapKey(this.deletedBy, event.id, key)
  }

  // Withdraw every delete asserted by `id`, returning the ids and addresses it had named
  withdraw = (id: string) => {
    const keys = mapPop(id, this.deletedBy) || []

    for (const key of keys) {
      const records = (this.deletes.get(key) || []).filter(record => record.id !== id)

      if (records.length > 0) {
        this.deletes.set(key, records)
      } else {
        this.deletes.delete(key)
      }
    }

    return keys
  }

  // No created_at check, since an id has no newer version and a same-second delete must apply
  isDeletedById = (event: TrustedEvent) =>
    some(spec({pubkey: event.pubkey}), this.deletes.get(event.id) || [])

  // A version published after the delete is not the one it named
  isDeletedByAddress = (event: TrustedEvent) =>
    isReplaceable(event) &&
    some(
      ({pubkey, created_at}) => pubkey === event.pubkey && created_at > event.created_at,
      this.deletes.get(getAddress(event)) || [],
    )

  isDeleted = (event: TrustedEvent) => this.isDeletedById(event) || this.isDeletedByAddress(event)

  clear = () => {
    this.deletes.clear()
    this.deletedBy.clear()
  }
}
