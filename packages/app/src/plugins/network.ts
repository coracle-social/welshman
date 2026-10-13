import {first} from "@welshman/lib"
import {sortEventsDesc, outbox, relays} from "@welshman/util"
import type {Filter} from "@welshman/util"
import {load, request, publish} from "@welshman/net"
import type {RequestOptions, PublishOptions} from "@welshman/net"
import {Router} from "./router.js"
import type {IApp} from "../app.js"

/**
 * Net utilities bound to the app's net context (its pool + repository). Reach
 * it via `app.use(Network)`.
 */
export class Network {
  private controller = new AbortController()

  constructor(readonly app: IApp) {
    app.onCleanup(() => this.controller.abort())
  }

  private withSignal = <T extends {signal?: AbortSignal}>(options: T) => ({
    ...options,
    signal: options.signal
      ? AbortSignal.any([options.signal, this.controller.signal])
      : this.controller.signal,
  })

  request = (options: Omit<RequestOptions, "context">) =>
    request({...this.withSignal(options), context: this.app.netContext})

  load = (options: Omit<RequestOptions, "autoClose" | "context">) =>
    load({...this.withSignal(options), context: this.app.netContext})

  publish = (options: Omit<PublishOptions, "context">) =>
    publish({...this.withSignal(options), context: this.app.netContext})

  loadUsingOutbox = async (pubkey: string, filter: Filter = {}, hints: string[] = []) => {
    const filters: Filter[] = [{...filter, authors: [pubkey]}]
    const scenario = await this.app.use(Router).resolve([...relays(hints), outbox(pubkey)])
    const events = await this.load({filters, relays: scenario.getUrls()})

    return first(sortEventsDesc(events))
  }

  // Like `loadUsingOutbox`, but for collections rather than a single replaceable/singleton value —
  // returns every matching event instead of just the newest one.
  loadAllUsingOutbox = async (pubkey: string, filter: Filter = {}, hints: string[] = []) => {
    const filters: Filter[] = [{...filter, authors: [pubkey]}]
    const scenario = await this.app.use(Router).resolve([...relays(hints), outbox(pubkey)])

    return this.load({filters, relays: scenario.getUrls()})
  }
}
