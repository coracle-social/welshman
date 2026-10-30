import EventEmitter from "events"
import {call, sleep, on} from "@welshman/lib"
import {isRelayUrl, matchFilters, Filter} from "@welshman/util"
import type {Repository, RepositoryUpdate} from "@welshman/store"
import {
  RelayMessage,
  RelayMessageType,
  ClientMessage,
  ClientMessageType,
  ClientEvent,
  ClientReq,
  ClientClose,
  ClientCount,
} from "./message.js"
import {Socket, SocketEvent} from "./socket.js"
import {Unsubscriber} from "./util.js"
import type {NetContext} from "./context.js"

export const LOCAL_RELAY_URL = "local://welshman.relay/"

export enum AdapterEvent {
  Receive = "receive",
}

export type AdapterEvents = {
  [AdapterEvent.Receive]: (message: RelayMessage, url: string) => void
}

export abstract class AbstractAdapter extends EventEmitter {
  _unsubscribers: Unsubscriber[] = []

  abstract urls: string[]
  abstract sockets: Socket[]
  abstract send(message: ClientMessage): void

  cleanup() {
    this.removeAllListeners()
    this._unsubscribers.splice(0).forEach(call)
  }
}

export class SocketAdapter extends AbstractAdapter {
  constructor(readonly socket: Socket) {
    super()

    this._unsubscribers.push(
      on(socket, SocketEvent.Receive, (message: RelayMessage, url: string) => {
        this.emit(AdapterEvent.Receive, message, url)
      }),
    )
  }

  get sockets() {
    return [this.socket]
  }

  get urls() {
    return [this.socket.url]
  }

  send(message: ClientMessage) {
    this.socket.send(message)
  }
}

export class LocalAdapter extends AbstractAdapter {
  subs = new Map<string, Filter[]>()

  constructor(readonly repository: Repository) {
    super()

    this._unsubscribers.push(
      on(repository, "update", ({added}: RepositoryUpdate) => {
        for (const [subId, filters] of this.subs.entries()) {
          for (const event of added) {
            if (matchFilters(filters, event)) {
              this.#receive([RelayMessageType.Event, subId, event])
            }
          }
        }
      }),
    )
  }

  get sockets() {
    return []
  }

  get urls() {
    return [LOCAL_RELAY_URL]
  }

  send(message: ClientMessage) {
    switch (message[0]) {
      case ClientMessageType.Event:
        return this.#handleEVENT(message as ClientEvent)
      case ClientMessageType.Close:
        return this.#handleCLOSE(message as ClientClose)
      case ClientMessageType.Count:
        return this.#handleCOUNT(message as ClientCount)
      case ClientMessageType.Req:
        return this.#handleREQ(message as ClientReq)
    }
  }

  #receive(message: RelayMessage) {
    this.emit(AdapterEvent.Receive, message, LOCAL_RELAY_URL)
  }

  #handleEVENT([_, event]: ClientEvent) {
    Promise.all([this.repository.publish(event), sleep(1)]).then(
      () => this.#receive([RelayMessageType.Ok, event.id, true, ""]),
      error => this.#receive([RelayMessageType.Ok, event.id, false, String(error)]),
    )
  }

  #handleCLOSE([_, subId]: ClientClose) {
    this.subs.delete(subId)
  }

  // As a relay would, refuse what the repository failed to answer, rather than leave it hanging
  async #handleCOUNT([_, subId, ...filters]: ClientCount) {
    try {
      // Callers generally expect async relays
      await sleep(1)

      const count = await this.repository.count(filters)

      this.#receive([RelayMessageType.Count, subId, {count}])
    } catch (error) {
      this.#receive([RelayMessageType.Closed, subId, `error: ${String(error)}`])
    }
  }

  async #handleREQ([_, subId, ...filters]: ClientReq) {
    this.subs.set(subId, filters)

    try {
      // Callers generally expect async relays
      await sleep(1)

      const events = await this.repository.query(filters)

      // The subscription may have been closed while the repository answered
      if (this.subs.has(subId)) {
        for (const event of events) {
          this.#receive([RelayMessageType.Event, subId, event])
        }

        this.#receive([RelayMessageType.Eose, subId])
      }
    } catch (error) {
      if (this.subs.delete(subId)) {
        this.#receive([RelayMessageType.Closed, subId, `error: ${String(error)}`])
      }
    }
  }
}

export class MockAdapter extends AbstractAdapter {
  constructor(
    readonly url: string,
    readonly send: (message: ClientMessage) => void,
  ) {
    super()
  }

  get sockets() {
    return []
  }

  get urls() {
    return [this.url]
  }

  receive = (message: RelayMessage) => {
    this.emit(AdapterEvent.Receive, message, this.url)
  }
}

export type AdapterContext = Partial<NetContext>

export const getAdapter = (url: string, context: AdapterContext = {}) => {
  if (context.getAdapter) {
    const adapter = context.getAdapter(url, context)

    if (adapter) {
      return adapter
    }
  }

  if (url === LOCAL_RELAY_URL) {
    if (!context.repository) {
      throw new Error("LOCAL_RELAY_URL cannot be used without context.repository")
    }

    return new LocalAdapter(context.repository)
  }

  if (isRelayUrl(url)) {
    if (!context.pool) {
      throw new Error("Unable to connect to relays without context.pool")
    }

    return new SocketAdapter(context.pool.get(url))
  }

  throw new Error(`Invalid relay url ${url}`)
}
