import {
  on,
  gt,
  now,
  noop,
  defer,
  mapPop,
  LRUCache,
  call,
  sortBy,
  first,
  batch,
  indexBy,
  omit,
} from "@welshman/lib"
import type {Maybe, MaybeAsync} from "@welshman/lib"
import {getIdFilters, sortEventsAsc, sortEventsDesc, getIdOrAddress} from "@welshman/util"
import type {Filter, TrustedEvent} from "@welshman/util"
import {derived, readable} from "./svelte.js"
import type {Readable, Unsubscriber} from "./svelte.js"
import {deriveDeduplicated, projection, projectFrom} from "./misc.js"
import type {Projection} from "./misc.js"
import type {ObserveOptions, Repository, RepositoryUpdate} from "./repository/core.js"

/** A `Projection` whose value comes from a `Repository`, with `load` for a fresh read. */
export type AsyncProjection<T> = Projection<T> & {
  load: () => Promise<T>
}

/** Build an `AsyncProjection` derived from another, whose `load` reads `src` fresh. */
export const projectAsync = <S, U>(
  src: AsyncProjection<S>,
  read: ($: S) => U,
): AsyncProjection<U> => ({...projectFrom(src, read), load: async () => read(await src.load())})

// The filters narrowed to `ids` and unlimited, for checking which of them match
const narrowFilters = (filters: Filter[], ids: string[]) =>
  filters.map(filter => ({
    ...omit(["limit"], filter),
    ids: filter.ids ? filter.ids.filter(id => ids.includes(id)) : ids,
  }))

// Events by id

export type EventsById = Map<string, TrustedEvent>

export type EventsByIdOptions = {
  filters: Filter[]
  repository: Repository
  includeDeleted?: boolean
}

export const getEventsById = async ({filters, repository, includeDeleted}: EventsByIdOptions) => {
  const events = await repository.query(filters, {includeDeleted})

  return indexBy(event => event.id, events)
}

// Keeps `eventsById` in step with the repository, refilling it when the read answers
const syncEventsById = (
  eventsById: EventsById,
  set: (eventsById: EventsById) => void,
): Required<Pick<ObserveOptions, "onLoad" | "onUpdate">> => ({
  onLoad: events => {
    eventsById.clear()

    for (const event of events) {
      eventsById.set(event.id, event)
    }

    set(eventsById)
  },
  onUpdate: ({added, removed}) => {
    let dirty = false

    for (const event of added) {
      eventsById.set(event.id, event)
      dirty = true
    }

    for (const id of removed) {
      dirty = eventsById.delete(id) || dirty
    }

    if (dirty) {
      set(eventsById)
    }
  },
})

/** The events matching `filters`, kept current. It holds its last value until the read answers. */
export const deriveEventsById = (options: EventsByIdOptions): AsyncProjection<EventsById> => {
  const {filters, repository, includeDeleted} = options
  const eventsById: EventsById = new Map()

  const $ = readable<EventsById>(eventsById, set =>
    repository.observe({filters, includeDeleted, ...syncEventsById(eventsById, set)}),
  )

  return {...projection($, () => eventsById), load: () => getEventsById(options)}
}

export type ObserveEventsByIdOptions = EventsByIdOptions & {
  onEvents: (eventsById: EventsById) => void
}

/** Calls `onEvents` with the matches once the read answers, then on each change, until stopped. */
export const observeEventsById = ({
  filters,
  repository,
  includeDeleted,
  onEvents,
}: ObserveEventsByIdOptions): Unsubscriber => {
  const {onLoad, onUpdate} = syncEventsById(new Map(), onEvents)

  let loaded = false

  return repository.observe({
    filters,
    includeDeleted,
    onLoad: events => {
      loaded = true
      onLoad(events)
    },
    // What changes before the read answers is in what onLoad receives
    onUpdate: update => {
      if (loaded) {
        onUpdate(update)
      }
    },
  })
}

const toArray = <T>(itemsById: Map<string, T>) => Array.from(itemsById.values())

export const deriveArray = <T>(itemsById: Projection<Map<string, T>>) =>
  projectFrom(itemsById, toArray)

export const deriveEventsArray = (eventsById: AsyncProjection<EventsById>) =>
  projectAsync(eventsById, toArray)

export const deriveEventsAsc = (eventsById: AsyncProjection<EventsById>) =>
  projectAsync(eventsById, $eventsById => sortEventsAsc($eventsById.values()))

export const deriveEventsDesc = (eventsById: AsyncProjection<EventsById>) =>
  projectAsync(eventsById, $eventsById => sortEventsDesc($eventsById.values()))

export const deriveEvents = (options: EventsByIdOptions) =>
  deriveEventsArray(deriveEventsById(options))

export type EventOptions = {
  repository: Repository
  includeDeleted?: boolean
  onDerive?: (filters: Filter[], ...args: any[]) => void
}

export const makeDeriveEvent = ({repository, includeDeleted = false, onDerive}: EventOptions) => {
  return (idOrAddress: string, ...args: any[]): AsyncProjection<Maybe<TrustedEvent>> => {
    const filters = getIdFilters([idOrAddress])
    const load = async () => {
      const events = await repository.query(filters, {includeDeleted})

      return first(events)
    }
    let event: Maybe<TrustedEvent>

    onDerive?.(filters, ...args)

    const $ = readable<Maybe<TrustedEvent>>(event, set =>
      repository.observe({
        filters,
        includeDeleted,
        onLoad: events => {
          event = first(events)
          set(event)
        },
        onUpdate: ({added, removed}) => {
          if (event && removed.has(event.id)) {
            event = undefined
            set(event)
          }

          for (const newEvent of added) {
            event = newEvent
            set(event)
          }
        },
      }),
    )

    return {...projection($, () => event), load}
  }
}

// Events by id by url

export type EventsByIdByUrl = Map<string, EventsById>

export const getEventsByIdByUrl = async ({
  filters,
  repository,
  includeDeleted,
}: EventsByIdOptions) => {
  const eventsByIdByUrl: EventsByIdByUrl = new Map()
  const events = await repository.query(filters, {includeDeleted})

  for (const event of events) {
    for (const url of repository.tracker.getRelays(event.id)) {
      let eventsById = eventsByIdByUrl.get(url)

      if (!eventsById) {
        eventsById = new Map()
        eventsByIdByUrl.set(url, eventsById)
      }

      eventsById.set(event.id, event)
    }
  }

  return eventsByIdByUrl
}

/** The events matching `filters`, grouped by each relay the tracker has seen them on. */
export const deriveEventsByIdByUrl = (
  options: EventsByIdOptions,
): AsyncProjection<EventsByIdByUrl> => {
  const {filters, repository, includeDeleted} = options
  const {tracker} = repository
  let eventsByIdByUrl: EventsByIdByUrl = new Map()

  const $ = readable<EventsByIdByUrl>(eventsByIdByUrl, set => {
    // Every match, keyed or not, so a relay seen later can key it
    const matched = new Map<string, TrustedEvent>()

    const addEvent = (url: string, event: TrustedEvent) => {
      const eventsById = eventsByIdByUrl.get(url)

      // The repository swaps a changed copy of a held event in under the same id.
      if (eventsById?.get(event.id) === event) return false

      // Create a new map so we can detect which key changed
      const newEventsById = new Map(eventsById)

      newEventsById.set(event.id, event)
      eventsByIdByUrl.set(url, newEventsById)

      return true
    }

    const removeEvent = (url: string, id: string) => {
      const eventsById = eventsByIdByUrl.get(url)

      if (eventsById?.has(id)) {
        eventsById.delete(id)

        if (eventsById.size === 0) {
          eventsByIdByUrl.delete(url)
        } else {
          // Create a new map so we can detect which key changed
          eventsByIdByUrl.set(url, new Map(eventsById))
        }

        return true
      }

      return false
    }

    const observe = () =>
      repository.observe({
        filters,
        includeDeleted,
        onLoad: events => {
          matched.clear()
          eventsByIdByUrl = new Map()

          for (const event of events) {
            matched.set(event.id, event)

            for (const url of tracker.getRelays(event.id)) {
              addEvent(url, event)
            }
          }

          set(eventsByIdByUrl)
        },
        onUpdate: ({added, removed}) => {
          let dirty = false

          for (const event of added) {
            matched.set(event.id, event)

            for (const url of tracker.getRelays(event.id)) {
              dirty = addEvent(url, event) || dirty
            }
          }

          for (const id of removed) {
            matched.delete(id)

            for (const url of tracker.getRelays(id)) {
              dirty = removeEvent(url, id) || dirty
            }
          }

          if (dirty) {
            set(eventsByIdByUrl)
          }
        },
      })

    let stop = observe()

    const unsubscribers = [
      on(tracker, "add", (id: string, url: string) => {
        const event = matched.get(id)

        if (event && addEvent(url, event)) {
          set(eventsByIdByUrl)
        }
      }),
      on(tracker, "remove", (id: string, url: string) => {
        if (removeEvent(url, id)) {
          set(eventsByIdByUrl)
        }
      }),
      on(tracker, "load", () => {
        stop()
        stop = observe()
      }),
      on(tracker, "clear", () => {
        eventsByIdByUrl = new Map()

        set(eventsByIdByUrl)
      }),
    ]

    return () => {
      stop()
      unsubscribers.forEach(call)
    }
  })

  return {...projection($, () => eventsByIdByUrl), load: () => getEventsByIdByUrl(options)}
}

export type EventsByIdForUrlOptions = EventsByIdOptions & {
  url: string
}

/** The events one relay has been seen to hold, with any limit counting only those events. */
export const getEventsByIdForUrl = async ({
  url,
  filters,
  repository,
  includeDeleted,
}: EventsByIdForUrlOptions) => {
  const events = await repository.query(filters, {includeDeleted, relay: url})

  return indexBy(event => event.id, events)
}

const onLookUpError = (error: unknown) =>
  console.error("Failed to look up events seen on a relay", error)

export const deriveEventsByIdForUrl = (
  options: EventsByIdForUrlOptions,
): AsyncProjection<EventsById> => {
  const {url, filters, repository, includeDeleted} = options
  const {tracker} = repository
  const eventsById: EventsById = new Map()

  const $ = readable(eventsById, set => {
    const sync = syncEventsById(eventsById, set)
    // Ids seen on the relay while the read is in flight, which the read may well answer itself
    let seenWhileReading: Maybe<Set<string>>
    let stopped = false

    const observe = () => {
      seenWhileReading = new Set()

      return repository.observe({
        filters,
        includeDeleted,
        relay: url,
        onUpdate: sync.onUpdate,
        onLoad: events => {
          const seen = seenWhileReading ?? []

          seenWhileReading = undefined
          sync.onLoad(events)

          for (const id of seen) {
            if (!eventsById.has(id)) {
              check(id)
            }
          }
        },
      })
    }

    // Look up stored events seen on the relay later, observing so a removal meanwhile stands
    const lookUp = (ids: string[]) => {
      const stopLookUp = repository.observe({
        filters: narrowFilters(filters, ids),
        includeDeleted,
        onUpdate: noop,
        onError: error => {
          stopLookUp()
          onLookUpError(error)
        },
        onLoad: events => {
          let dirty = false

          stopLookUp()

          for (const event of events) {
            if (!stopped && tracker.hasRelay(event.id, url) && !eventsById.has(event.id)) {
              eventsById.set(event.id, event)
              dirty = true
            }
          }

          if (dirty) {
            set(eventsById)
          }
        },
      })
    }

    const check = batch(100, (ids: string[]) => {
      if (!stopped) lookUp(ids)
    })

    const reset = () => {
      stop()
      stop = observe()
    }

    let stop = observe()

    const unsubscribers = [
      on(tracker, "add", (id: string, trackedUrl: string) => {
        if (trackedUrl === url && !eventsById.has(id)) {
          if (seenWhileReading) {
            seenWhileReading.add(id)
          } else {
            check(id)
          }
        }
      }),
      on(tracker, "remove", (id: string, trackedUrl: string) => {
        if (trackedUrl === url && eventsById.delete(id)) {
          set(eventsById)
        }
      }),
      on(tracker, "load", reset),
      on(tracker, "clear", reset),
    ]

    return () => {
      stopped = true
      stop()
      unsubscribers.forEach(call)
    }
  })

  return {...projection($, () => eventsById), load: () => getEventsByIdForUrl(options)}
}

// Items by key

export type ItemsByKey<T> = Map<string, T>

export type EventToItem<T> = (event: TrustedEvent) => MaybeAsync<Maybe<T>>

export type GetItem<T> = (key: string, ...args: any[]) => MaybeAsync<Maybe<T>>

/** Items keyed from events, with a `read` that waits out the query and parses still pending. */
export type ItemCollection<T> = Projection<ItemsByKey<T>> & {
  read: (key: string) => MaybeAsync<Maybe<T>>
}

type Pending = Map<string | symbol, Promise<unknown>>

const asCollection = <T>(
  $: Readable<ItemsByKey<T>>,
  itemsByKey: ItemsByKey<T>,
  pending: Pending,
  repository: Repository,
): ItemCollection<T> => {
  const self = projection($, () => itemsByKey)

  // While subscribed, wait out pending writes, then the query and the parses outstanding after it
  const read = (key: string) => {
    const writes = repository.pendingWrites()

    return (
      (writes ? undefined : itemsByKey.get(key)) ??
      call(async () => {
        const unsubscribe = $.subscribe(noop)

        try {
          await writes

          if (!itemsByKey.has(key)) {
            await pending.get(QUERY)
            await Promise.all(pending.values())
          }

          return itemsByKey.get(key)
        } finally {
          unsubscribe()
        }
      })
    )
  }

  return {...self, read}
}

const onParseError = (error: unknown) =>
  console.warn("Failed to build an item from an event", error)

// A sync parse's item, or undefined while an async one waits in `pending` to reach `later`
const buildItem = <T>(
  event: TrustedEvent,
  eventToItem: EventToItem<T>,
  pending: Pending,
  later: (item: Maybe<T>) => void,
) => {
  let item: Maybe<T>

  try {
    const itemOrPromise = eventToItem(event)

    if (itemOrPromise instanceof Promise) {
      const isPending = () => pending.get(event.id) === parse

      const parse: Promise<unknown> = itemOrPromise
        .then(parsed => {
          if (isPending()) later(parsed)
        })
        .catch(onParseError)
        .finally(() => {
          if (isPending()) pending.delete(event.id)
        })

      pending.set(event.id, parse)
    } else {
      item = itemOrPromise
    }
  } catch (error) {
    onParseError(error)
  }

  return item
}

// The read a subscription starts is tracked with the parses, so `read` waits for both
const QUERY = Symbol("query")

const onCollectionError = (error: unknown) => console.error("Failed to read a collection", error)

// Observe the repository, recording the read in `pending` until it answers or the observer stops
const observePending = (
  repository: Repository,
  pending: Pending,
  options: ObserveOptions,
): Unsubscriber => {
  const loaded = defer<void>()

  const done = () => {
    if (pending.get(QUERY) === loaded) pending.delete(QUERY)
  }

  pending.set(QUERY, loaded)

  const stop = repository.observe({
    ...options,
    onLoad: events => {
      options.onLoad?.(events)
      done()
      loaded.resolve()
    },
    // A failed read leaves the index as it was, which is what a waiting `read` answers from
    onError: error => {
      onCollectionError(error)
      done()
      loaded.resolve()
    },
  })

  return () => {
    stop()
    done()
    loaded.resolve()
  }
}

export type ItemsByKeyOptions<T> = {
  getKey: (item: T) => string
  filters: Filter[]
  repository: Repository
  eventToItem: EventToItem<T>
  includeDeleted?: boolean
}

export const deriveItemsByKey = <T>({
  getKey,
  filters,
  repository,
  eventToItem,
  includeDeleted,
}: ItemsByKeyOptions<T>): ItemCollection<T> => {
  const pending: Pending = new Map()
  const itemsByKey = new Map<string, T>()
  // The event owning each key, so removing a superseded event leaves its successor's entry
  const ownerByKey = new Map<string, string>()
  // The key each event contributed, for teardown.
  const keyById = new Map<string, string>()

  const $ = readable(itemsByKey, set => {
    const commit = (id: string, item: Maybe<T>) => {
      if (item) {
        const key = getKey(item)

        itemsByKey.set(key, item)
        ownerByKey.set(key, id)
        keyById.set(id, key)
      }

      return Boolean(item)
    }

    const addEvent = (event: TrustedEvent) => {
      let added = false

      if (!pending.has(event.id) && !keyById.has(event.id)) {
        const item = buildItem(event, eventToItem, pending, parsed => {
          if (commit(event.id, parsed)) set(itemsByKey)
        })

        added = commit(event.id, item)
      }

      return added
    }

    const removeEvent = (id: string) => {
      const key = mapPop(id, keyById)
      const owns = key !== undefined && ownerByKey.get(key) === id

      pending.delete(id)

      if (owns) {
        ownerByKey.delete(key)
        itemsByKey.delete(key)
      }

      return owns
    }

    return observePending(repository, pending, {
      filters,
      includeDeleted,
      // The index outlives a subscription, so a subscribe drops what left the repository meanwhile
      onLoad: events => {
        const ids = new Set(events.map(event => event.id))
        let dirty = false

        for (const id of Array.from(keyById.keys())) {
          if (!ids.has(id)) {
            dirty = removeEvent(id) || dirty
          }
        }

        for (const event of events) {
          dirty = addEvent(event) || dirty
        }

        if (dirty) set(itemsByKey)
      },
      onUpdate: ({added, removed}) => {
        let dirty = false

        for (const event of added) {
          dirty = addEvent(event) || dirty
        }

        for (const id of removed) {
          dirty = removeEvent(id) || dirty
        }

        if (dirty) set(itemsByKey)
      },
    })
  })

  return asCollection($, itemsByKey, pending, repository)
}

// Items by key, scoped by relay url

export type ItemsByKeyByUrlOptions<T> = {
  // Compute the composite key for an item as seen on a specific relay, e.g.
  // `${url}'${groupId}` for NIP-29 group metadata or `${url}` for a per-relay
  // replaceable. The url makes otherwise-colliding events (the same d-tag on
  // different relays) distinct entries. Return `undefined` to exclude the item
  // on that relay (e.g. it fails a relay-signed check).
  getKey: (item: T, url: string) => string | undefined
  filters: Filter[]
  repository: Repository
  eventToItem: EventToItem<T>
  includeDeleted?: boolean
  // A store whose changes (after the first) trigger a full re-evaluation. Use it
  // when `getKey` depends on external state that can settle after the events —
  // e.g. a relay's self pubkey loaded from NIP-11.
  revalidateOn?: Readable<unknown>
}

/** Like `deriveItemsByKey`, but keying each event once per relay the tracker has seen it on. */
export const deriveItemsByKeyByUrl = <T>({
  getKey,
  filters,
  repository,
  eventToItem,
  includeDeleted,
  revalidateOn,
}: ItemsByKeyByUrlOptions<T>): ItemCollection<T> => {
  const {tracker} = repository
  const pending: Pending = new Map()
  const itemsByKey = new Map<string, T>()
  // Which event currently owns each key, as in `deriveItemsByKey`.
  const ownerByKey = new Map<string, string>()
  // The key each event contributed on each relay url, for teardown.
  const keysById = new Map<string, Map<string, string>>()
  // What each event parsed to, so re-keying it never parses it again
  const itemsById = new Map<string, T>()

  const $ = readable(itemsByKey, set => {
    const setKey = (key: string, id: string, url: string, item: T) => {
      itemsByKey.set(key, item)
      ownerByKey.set(key, id)

      let byUrl = keysById.get(id)

      if (!byUrl) {
        byUrl = new Map()
        keysById.set(id, byUrl)
      }

      byUrl.set(url, key)
    }

    const dropKey = (key: string, id: string) => {
      // Only remove if this id still owns the key (guards against a replaceable
      // event having already taken it over).
      if (ownerByKey.get(key) === id) {
        itemsByKey.delete(key)
        ownerByKey.delete(key)

        return true
      }

      return false
    }

    // Keys the item on each tracked relay it lacks a key for, including relays seen mid-parse
    const commit = (id: string, item: Maybe<T>) => {
      let keyed = false

      if (item) {
        itemsById.set(id, item)

        for (const url of tracker.getRelays(id)) {
          const key = keysById.get(id)?.has(url) ? undefined : getKey(item, url)

          if (key !== undefined) {
            setKey(key, id, url, item)
            keyed = true
          }
        }
      }

      return keyed
    }

    // Commit an item that arrives on its own, as a parse or a relay seen later
    const commitAlone = (id: string, item: Maybe<T>) => {
      if (commit(id, item)) set(itemsByKey)
    }

    const addEvent = (event: TrustedEvent) => {
      const parsed = itemsById.get(event.id)
      let keyed = false

      if (parsed) {
        keyed = commit(event.id, parsed)
      } else if (!pending.has(event.id)) {
        const item = buildItem(event, eventToItem, pending, later => commitAlone(event.id, later))

        keyed = commit(event.id, item)
      }

      return keyed
    }

    const removeEvent = (id: string) => {
      const byUrl = mapPop(id, keysById)
      let dirty = false

      pending.delete(id)
      itemsById.delete(id)

      for (const key of byUrl?.values() ?? []) {
        dirty = dropKey(key, id) || dirty
      }

      return dirty
    }

    const removeEventUrl = (id: string, url: string) => {
      const byUrl = keysById.get(id)
      const key = byUrl?.get(url)

      if (!byUrl || key === undefined) return false

      byUrl.delete(url)

      if (byUrl.size === 0) {
        keysById.delete(id)
      }

      return dropKey(key, id)
    }

    const clear = () => {
      const dirty = itemsByKey.size > 0

      itemsByKey.clear()
      ownerByKey.clear()
      keysById.clear()

      return dirty
    }

    const stop = observePending(repository, pending, {
      filters,
      includeDeleted,
      onLoad: events => {
        const ids = new Set(events.map(event => event.id))
        let dirty = false

        for (const id of Array.from(itemsById.keys())) {
          if (!ids.has(id)) {
            dirty = removeEvent(id) || dirty
          }
        }

        for (const event of events) {
          dirty = addEvent(event) || dirty
        }

        if (dirty) set(itemsByKey)
      },
      onUpdate: ({added, removed}) => {
        let dirty = false

        for (const event of added) {
          dirty = addEvent(event) || dirty
        }

        for (const id of removed) {
          dirty = removeEvent(id) || dirty
        }

        if (dirty) set(itemsByKey)
      },
    })

    // Re-key every parsed item, since the tracker's relays or `getKey`'s answers have changed
    const rebuild = () => {
      let dirty = clear()

      for (const [id, item] of itemsById) {
        dirty = commit(id, item) || dirty
      }

      if (dirty) set(itemsByKey)
    }

    const unsubscribers = [
      on(tracker, "add", (id: string) => commitAlone(id, itemsById.get(id))),
      on(tracker, "remove", (id: string, url: string) => {
        if (removeEventUrl(id, url)) {
          set(itemsByKey)
        }
      }),
      on(tracker, "load", rebuild),
      on(tracker, "clear", () => {
        if (clear()) set(itemsByKey)
      }),
    ]

    // Re-evaluate everything when external key state (e.g. relay self pubkeys)
    // changes. The first emission fires synchronously on subscribe and is the
    // initial state we already built, so skip it.
    if (revalidateOn) {
      let initialized = false

      unsubscribers.push(
        revalidateOn.subscribe(() => {
          if (initialized) {
            rebuild()
          } else {
            initialized = true
          }
        }),
      )
    }

    return () => {
      stop()
      unsubscribers.forEach(call)
    }
  })

  return asCollection($, itemsByKey, pending, repository)
}

export const deriveItems = <T>(itemsByKeyStore: Readable<ItemsByKey<T>>) =>
  derived(itemsByKeyStore, itemsByKey => Array.from(itemsByKey.values()))

export const deriveItemsSorted = <T>(sortFn: (item: T) => number, itemsStore: Readable<T[]>) =>
  derived(itemsStore, items => sortBy(sortFn, items))

export const makeDeriveItem = <T>(
  itemsByKeyStore: Readable<ItemsByKey<T>>,
  onDerive?: (key: string, ...args: any[]) => unknown,
) => {
  return (key?: string, ...args: any[]) => {
    if (!key) return readable(undefined)

    // Nothing awaits this, so a failed load has nowhere to go
    Promise.resolve(onDerive?.(key, ...args)).catch(noop)

    return deriveDeduplicated(itemsByKeyStore, itemsByKey => itemsByKey.get(key))
  }
}

// Item loaders

export type LoadItem = (key: string, ...args: any[]) => Promise<unknown>

export const makeForceLoadItem = <T>(loadItem: LoadItem, getItem: GetItem<T>) => {
  return async (key: string, ...args: any[]) => {
    await loadItem(key, ...args)

    return getItem(key)
  }
}

export type MakeLoadItemOptions = {
  getFetched?: (key: string) => number
  setFetched?: (key: string, ts: number) => void
  getSource?: (...args: any[]) => string
  maxSize?: number
  timeout?: number
}

export const makeLoadItem = <T>(
  loadItem: LoadItem,
  getItem: GetItem<T>,
  options: MakeLoadItemOptions = {},
) => {
  const timeout = options.timeout || 3600
  const maxSize = options.maxSize || 10_000
  const fetched = new LRUCache<string, number>(maxSize)
  const getFetched = options.getFetched || ((key: string) => fetched.get(key) || 0)
  const setFetched = options.setFetched || ((key: string, ts: number) => fetched.set(key, ts))
  const getSource = options.getSource || ((...args: any[]) => JSON.stringify(args))
  const sourceFetched = new LRUCache<string, number>(maxSize)
  const attempts = new LRUCache<string, number>(maxSize)
  const pending = new Map<string, Promise<Maybe<T>>>()

  return async (key: string, ...args: any[]): Promise<Maybe<T>> => {
    const stale = await getItem(key)

    // If we have an item, reload if it's relatively recent
    if (stale && getFetched(key) > now() - timeout) {
      return stale
    }

    const source = `${key}:${getSource(...args)}`
    const pendingItem = pending.get(source)

    // If we already are loading from this source, await and return
    if (pendingItem) {
      return pendingItem
    }

    const attempt = attempts.get(source) || 0

    // Use exponential backoff to throttle repeat attempts against the same source
    if (gt(sourceFetched.get(source), now() - Math.pow(2, attempt))) {
      return stale
    }

    attempts.set(source, attempt + 1)
    sourceFetched.set(source, now())

    setFetched(key, now())

    const promise = loadItem(key, ...args).then(() => getItem(key))

    pending.set(source, promise)

    let item

    try {
      item = await promise
    } finally {
      pending.delete(source)
    }

    if (item) {
      attempts.pop(source)
    }

    return item
  }
}

// Miscellaneous other stuff

export const deriveIsDeleted = (repository: Repository, event: TrustedEvent): Projection<boolean> =>
  projection(
    readable(false, set => {
      const idOrAddress = getIdOrAddress(event)

      set(repository.isDeleted(event))

      const unsubscribers = [
        on(repository, "update", ({removed, added}: RepositoryUpdate) => {
          if (removed.has(event.id)) {
            set(true)
          }

          for (const event of added) {
            if (getIdOrAddress(event) === idOrAddress) {
              set(false)
            }
          }
        }),
        on(repository, "clear", () => set(repository.isDeleted(event))),
      ]

      return () => unsubscribers.forEach(call)
    }),
    () => repository.isDeleted(event),
  )
