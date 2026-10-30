# @welshman/store

[![version](https://badgen.net/npm/v/@welshman/store)](https://npmjs.com/package/@welshman/store)

Event storage and reactive stores for nostr clients. The package holds an app's events in a [repository](./repository), in memory or in SQLite in a worker, records which relays each event came from, and derives live-updating stores from them. It also provides persisted, throttled and getter-enhanced stores.

## What's Included

- **Repositories** - `MemoryRepository` and `SqliteRepository`, behind one async `Repository` interface
- **Tracker** - Which relays each event was seen on
- **Derivations** - Live maps and arrays of events, or of items decoded from events, that update as the repository changes, optionally keyed per relay
- **Loaders** - Cached, deduplicated item loaders with exponential backoff
- **Stores** - `writable`, `readable`, `derived` and `get`, vendored from `svelte/store` so `$store` works in Svelte components without a svelte dependency
- **Synced stores** - Writable stores persisted to a `StorageProvider`
- **Throttled stores and getters** - Throttled notifications, and synchronous `get()` access that subscribes when called often

## Quick Example

```typescript
import {NAMED_PEOPLE, hexTags, tagValues} from '@welshman/util'
import type {TrustedEvent} from '@welshman/util'
import {MemoryRepository, deriveItemsByKey} from '@welshman/store'

const repository = new MemoryRepository()

type PeopleList = {event: TrustedEvent; pubkeys: string[]}

// `eventToItem` returns undefined to skip an event
const listsByPubkey = deriveItemsByKey<PeopleList>({
  repository,
  filters: [{kinds: [NAMED_PEOPLE]}],
  eventToItem: (event: TrustedEvent) =>
    event.tags.length > 1 ? {event, pubkeys: tagValues(hexTags("p"), event.tags)} : undefined,
  getKey: list => list.event.pubkey,
})
```

With `@welshman/app`, `app.use(Domain).reader(Kind)` is a ready-made `eventToItem` for any domain kind.

## Installation

```bash
npm install @welshman/store
```

`SqliteRepository` in a browser also needs `@sqlite.org/sqlite-wasm`.
