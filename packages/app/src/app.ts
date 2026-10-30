import {call} from "@welshman/lib"
import {isDVMKind, isEphemeralKind} from "@welshman/util"
import type {TrustedEvent, RouteOverrides} from "@welshman/util"
import {MemoryRepository} from "@welshman/store"
import type {Unsubscriber, Repository} from "@welshman/store"
import {Pool, WrapManager} from "@welshman/net"
import type {NetContext, AdapterFactory} from "@welshman/net"
import type {User} from "./user.js"
import type {AppPolicy} from "./policy.js"

export type AppConfig = {
  dufflepudUrl?: string
  getDefaultRelays?: () => string[]
  getIndexerRelays?: () => string[]
  getSearchRelays?: () => string[]
  // Routes the app resolves itself in place of the router, e.g. to keep to its own relays
  routes?: RouteOverrides
}

export type AppOptions = {
  user?: User
  config?: AppConfig
  getAdapter?: AdapterFactory
  policies?: AppPolicy[]
  // Where events live; defaults to one held in memory for the life of the app
  repository?: Repository
  // Pass one restored alongside a persistent repository, or every stored wrap is unwrapped again
  wrapManager?: WrapManager
}

export type Plugin<T = unknown> = new (app: IApp) => T

export interface IApp {
  user?: User
  config: AppConfig
  use: <T>(Ctor: Plugin<T>) => T
  onCleanup: (unsubscriber: Unsubscriber) => void
  netContext: NetContext
  pool: Pool
  repository: Repository
  wrapManager: WrapManager
  ingestEvent: (event: TrustedEvent, url: string) => Promise<void>
}

const onIngestError = (error: unknown) => console.error("Failed to store an event", error)

const onClearError = (error: unknown) => console.error("Failed to clear the repository", error)

/** One identity's repository, socket pool and wrap manager, with a `use` registry of plugins. */
export class App implements IApp {
  user?: User
  config: AppConfig
  netContext: NetContext
  pool: Pool
  repository: Repository
  wrapManager: WrapManager

  private singletons = new Map<Plugin, unknown>()
  private unsubscribers: Unsubscriber[] = []

  constructor(options: AppOptions = {}) {
    this.user = options.user
    this.config = options.config ?? {}
    this.pool = new Pool()
    this.repository = options.repository ?? new MemoryRepository()
    this.wrapManager = options.wrapManager ?? new WrapManager({repository: this.repository})
    this.netContext = {
      pool: this.pool,
      repository: this.repository,
      getAdapter: options.getAdapter,
    }

    // What the app made for itself goes with it; what was passed in belongs to the caller
    if (!options.repository) {
      this.onCleanup(() => {
        this.repository.clear().catch(onClearError)
      })
    }

    if (!options.wrapManager) {
      this.onCleanup(() => this.wrapManager.clear())
    }

    for (const policy of options.policies ?? []) {
      this.onCleanup(policy(this))
    }
  }

  use = <T>(Ctor: Plugin<T>): T => {
    let instance = this.singletons.get(Ctor) as T | undefined

    if (!instance) {
      this.singletons.set(Ctor, (instance = new Ctor(this)))
    }

    return instance
  }

  /** Stores and tracks a relay's event unless it's a DVM or ephemeral kind, logging any failure. */
  ingestEvent = async (event: TrustedEvent, url: string) => {
    if (!isDVMKind(event.kind) && !isEphemeralKind(event.kind)) {
      this.repository.tracker.track(event.id, url)
      await this.repository.publish(event).catch(onIngestError)
    }
  }

  onCleanup = (unsubscriber: Unsubscriber) => {
    this.unsubscribers.push(unsubscriber)
  }

  cleanup() {
    // Unwind in reverse, since some teardowns only compose LIFO
    this.unsubscribers.slice().reverse().forEach(call)

    this.pool.clear()
  }
}
