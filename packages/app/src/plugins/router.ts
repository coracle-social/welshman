import {uniq, noop} from "@welshman/lib"
import type {Maybe} from "@welshman/lib"
import {Resolver, Address, isReplaceableKind} from "@welshman/util"
import type {RelayRoute, RelaySelection, IEventRef, ResolveRoute} from "@welshman/util"
import type {FeedRouter} from "@welshman/feeds"
import {RelayLists} from "./relayLists.js"
import {MessagingRelayLists} from "./messagingRelayLists.js"
import {RelayStats} from "./relayStats.js"
import type {IApp} from "../app.js"

// The id a reference names, or the address of the replaceable event it names
const getRefIdOrAddress = (ref: IEventRef) => {
  let idOrAddress = ref.id

  if (!idOrAddress && ref.pubkey && ref.kind !== undefined && isReplaceableKind(ref.kind)) {
    idOrAddress = new Address(ref.kind, ref.pubkey, ref.identifier ?? "").toString()
  }

  return idOrAddress
}

/**
 * The app's relay router. Reach it via `app.use(Router)`.
 *
 * `resolve(selections)` turns the declarative `RelaySelection` DSL (from
 * `@welshman/util`) into a scored `RelayScenario`. `resolver` turns a single
 * declarative route into concrete urls (the domain kinds' resolver, injected via
 * `app.use(Domain)`).
 */
export class Router implements FeedRouter {
  resolver: Resolver

  constructor(readonly app: IApp) {
    this.resolver = new Resolver(this.resolveRoute, {
      getRelayQuality: url => this.app.use(RelayStats).getQuality(url),
      getDefaultRelays: this.app.config.getDefaultRelays,
    })
  }

  // Resolve selections into a scored `RelayScenario`
  resolve = (selections: RelaySelection[]) => this.resolver.scenario(selections)

  // Resolve a single route into concrete relay urls, through the app's override for its type if it has one.
  resolveRoute = (route: RelayRoute) => {
    // Overrides are keyed by type, so the one found takes this route
    const override = this.app.config.routes?.[route.type] as Maybe<ResolveRoute>

    return override ? override(route) : this.resolveOwnRoute(route)
  }

  private resolveOwnRoute = (route: RelayRoute) => {
    switch (route.type) {
      // Signed out is a legitimate state on a read path, so contribute no relays
      // rather than rejecting the whole resolution.
      case "userInbox":
        return this.inboxRelays(this.app.user?.pubkey)
      case "userOutbox":
        return this.outboxRelays(this.app.user?.pubkey)
      case "userMessaging":
        return this.messagingRelays(this.app.user?.pubkey)
      case "pubkeyInbox":
        return this.inboxRelays(route.pubkey)
      case "pubkeyOutbox":
        return this.outboxRelays(route.pubkey)
      case "pubkeyMessaging":
        return this.messagingRelays(route.pubkey)
      case "eventInbox":
        return this.resolveEvent(route.ref, this.inboxRelays)
      case "eventOutbox":
        return this.resolveEvent(route.ref, this.outboxRelays)
      case "seen":
        return this.resolveSeen(route.ref)
      case "index":
        return this.app.config.getIndexerRelays?.() ?? []
      case "search":
        return this.app.config.getSearchRelays?.() ?? []
      case "relay":
        return [route.url]
    }
  }

  // A pubkey's read relays (its inbox — where to deliver so it receives events).
  private inboxRelays = async (pubkey?: string) =>
    pubkey ? ((await this.app.use(RelayLists).load(pubkey).catch(noop))?.readUrls() ?? []) : []

  // A pubkey's write relays (its outbox — where its events live).
  private outboxRelays = async (pubkey?: string) =>
    pubkey ? ((await this.app.use(RelayLists).load(pubkey).catch(noop))?.writeUrls() ?? []) : []

  // A pubkey's NIP-17 messaging relays.
  private messagingRelays = async (pubkey?: string) =>
    pubkey ? ((await this.app.use(MessagingRelayLists).load(pubkey).catch(noop))?.urls() ?? []) : []

  // Resolve an event reference to a pubkey's relays: route directly to a known
  // pubkey, else look the event up in the repository to find its author, else fall
  // back to any relay hints on the reference.
  private resolveEvent = async (
    ref: IEventRef,
    getRelays: (pubkey?: string) => Promise<string[]>,
  ) => {
    const relays = ref.relays ? [...ref.relays] : []

    if (ref.pubkey) {
      relays.push(...(await getRelays(ref.pubkey)))
    }

    if (ref.id) {
      const event = await this.app.repository.getEvent(ref.id)

      if (event) {
        relays.push(...(await getRelays(event.pubkey)))
      }
    }

    return uniq(relays)
  }

  // The reference's hints, plus the tracker's relays once reading the event has hydrated them
  private resolveSeen = async (ref: IEventRef) => {
    const relays = ref.relays ? [...ref.relays] : []
    const idOrAddress = getRefIdOrAddress(ref)

    if (idOrAddress) {
      const event = await this.app.repository.getEvent(idOrAddress)
      const id = event?.id ?? ref.id

      if (id) {
        relays.push(...this.app.repository.tracker.getRelays(id))
      }
    }

    return relays
  }
}
