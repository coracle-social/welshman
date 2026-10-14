import {decode, neventEncode} from "nostr-tools/nip19"
import type {AddressPointer, EventPointer} from "nostr-tools/nip19"
import {removeUndefined, tryCatch, uniq} from "@welshman/lib"
import {Address} from "./Address.js"
import {getIdFilters} from "./Filters.js"
import type {Filter} from "./Filters.js"
import {fromNostrURI} from "./Links.js"
import {eventOutbox, relays, seen} from "./RelaySelection.js"
import type {RelaySelection} from "./RelaySelection.js"
import type {TrustedEvent} from "./Events.js"

// An event named by id or address, with whatever is known about its author and where to find it.
export type IEventRef = {
  id?: string
  pubkey?: string
  kind?: number
  identifier?: string
  relays?: string[]
}

// An IEventRef with conversions and lookups that work whether it names an id or an address.
export class EventRef implements IEventRef {
  readonly id?: string
  readonly pubkey?: string
  readonly kind?: number
  readonly identifier?: string
  readonly relays: string[]

  constructor({id, pubkey, kind, identifier, relays = []}: IEventRef) {
    this.id = id
    this.pubkey = pubkey
    this.kind = kind
    this.identifier = identifier
    this.relays = relays
  }

  // A replaceable event gets its identifier too, so the reference keys the way the event does.
  static fromEvent(event: TrustedEvent, relays: string[] = []) {
    const {id, pubkey, kind} = event
    const {identifier} = Address.fromEvent(event)

    return new EventRef({id, pubkey, kind, identifier, relays})
  }

  // An event pointer names its author `author`, where an address pointer names it `pubkey`.
  static fromPointer(pointer: EventPointer | AddressPointer) {
    return "id" in pointer
      ? new EventRef({
          id: pointer.id,
          pubkey: pointer.author,
          kind: pointer.kind,
          relays: pointer.relays,
        })
      : new EventRef(pointer)
  }

  static fromAddress({kind, pubkey, identifier, relays}: Address) {
    return new EventRef({kind, pubkey, identifier, relays})
  }

  static fromString(idOrAddress: string, relays: string[] = []) {
    return Address.isAddress(idOrAddress)
      ? EventRef.fromAddress(Address.from(idOrAddress, relays))
      : new EventRef({id: idOrAddress, relays})
  }

  // Two references to one event pool what each knows, and the first wins where they disagree.
  static merge(a: IEventRef, b: IEventRef) {
    return new EventRef({
      id: a.id ?? b.id,
      pubkey: a.pubkey ?? b.pubkey,
      kind: a.kind ?? b.kind,
      identifier: a.identifier ?? b.identifier,
      relays: uniq([...(a.relays ?? []), ...(b.relays ?? [])]),
    })
  }

  // Reads a note, nevent or naddr, with or without its nostr: prefix.
  static fromNip19(entity: string) {
    const decoded = tryCatch(() => decode(fromNostrURI(entity)))

    switch (decoded?.type) {
      case "note":
        return new EventRef({id: decoded.data})
      case "nevent":
      case "naddr":
        return EventRef.fromPointer(decoded.data)
    }
  }

  getAddress = () =>
    this.kind !== undefined && this.pubkey && this.identifier !== undefined
      ? new Address(this.kind, this.pubkey, this.identifier, this.relays)
      : undefined

  // The specific version the reference names, when it names one.
  getIdOrAddress = () => this.id ?? this.getAddress()?.toString()

  // Whichever version is current, as getIdOrAddress names an event.
  getAddressOrId = () => this.getAddress()?.toString() ?? this.id

  // Every key the event can be found under, as getIdAndAddress(event) gives them.
  getIdAndAddress = () => removeUndefined([this.id, this.getAddress()?.toString()])

  getFilters = (): Filter[] => {
    const idOrAddress = this.getIdOrAddress()

    return idOrAddress ? getIdFilters([idOrAddress]) : []
  }

  // The hints it carries, the relays it has been seen on, and its author's outbox.
  getRelaySelections = (): RelaySelection[] => [
    ...relays(this.relays),
    seen(this),
    eventOutbox(this),
  ]

  // An nevent when it has an id, and an naddr when it only has an address.
  toNip19 = () =>
    this.id
      ? neventEncode({id: this.id, author: this.pubkey, kind: this.kind, relays: this.relays})
      : this.getAddress()?.toNaddr()
}
