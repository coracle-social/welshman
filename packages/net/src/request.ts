import {on, ms, now, sleep, flatten, defer, call, randomId} from "@welshman/lib"
import {
  Filter,
  matchFilters,
  TrustedEvent,
  verifyEvent,
  deduplicateEvents,
  getFilterResultCardinality,
} from "@welshman/util"
import {
  ClientMessage,
  RelayMessage,
  ClientMessageType,
  getSubscriptions,
  isClientReq,
  setMultiplex,
  setPriority,
  isRelayEvent,
  isRelayEose,
  isRelayClosed,
  isTerminalReason,
} from "./message.js"
import {getAdapter, AdapterContext, AdapterEvent} from "./adapter.js"
import {SocketEvent, SocketStatus} from "./socket.js"
import {Tracker} from "@welshman/store"
import {catchUpFilter} from "./util.js"

export const AUTO_CLOSE_TIMEOUT = 8_000

export type IsEventValid = (event: TrustedEvent, url: string) => boolean

export type BaseRequestOptions = {
  signal?: AbortSignal
  priority?: number
  // False sends each REQ as it was asked for, rather than merged with others queued beside it
  multiplex?: boolean
  tracker?: Tracker
  context?: AdapterContext
  autoClose?: boolean
  timeout?: number
  resubscribeAttempts?: number
  isEventValid?: IsEventValid
  onEvent?: (event: TrustedEvent, url: string) => void
  onDeleted?: (event: unknown, url: string) => void
  onInvalid?: (event: unknown, url: string) => void
  onFiltered?: (event: TrustedEvent, url: string) => void
  onDuplicate?: (event: TrustedEvent, url: string) => void
  onDisconnect?: (url: string) => void
  onEose?: (url: string) => void
  onClosed?: (message: string, url: string) => void
  onClose?: () => void
}

export type RequestOneOptions = BaseRequestOptions & {
  relay: string
  filters: Filter[]
}

export const requestOne = (options: RequestOneOptions) => {
  // An already-aborted signal never fires its listener, so bail before building
  // an adapter — that would pull a socket out of the pool for a request no one
  // is waiting on, and nothing would ever close it
  if (options.signal?.aborted) {
    return Promise.resolve([] as TrustedEvent[])
  }

  // Every subscription id we own, used to decide whether a message is ours
  const ids = new Set<string>()
  // Ids the relay still has subscription state for, which we're responsible for closing
  const open = new Set<string>()
  // Ids we're still waiting on, whether via eose or closed
  const pending = new Set<string>()
  // What each id asked for, so a dropped subscription can be asked for again
  const filtersById = new Map<string, Filter>()
  // Ids the relay has refused, and how long they have been refused for
  const retriesById = new Map<string, {attempts: number; since: number}>()
  const events: TrustedEvent[] = []
  const deferred = defer<TrustedEvent[]>()
  const tracker = options.tracker || new Tracker()
  const adapter = getAdapter(options.relay, options.context)
  const isEventValid: IsEventValid = options.isEventValid || (event => verifyEvent(event))
  // Surviving a refusal is opt-in: a caller that wants one says how many times to ask again
  const resubscribeAttempts = options.resubscribeAttempts || 0

  let closed = false
  let sent = false
  let timeoutId: ReturnType<typeof setTimeout> | undefined

  const sendReq = (id: string, filter: Filter) =>
    adapter.send(
      setMultiplex(
        setPriority([ClientMessageType.Req, id, filter], options.priority),
        options.multiplex,
      ),
    )

  // An auto-closing request closes even if the relay never eoses, so it can't leak
  const startTimeout = () => {
    if (options.timeout || options.autoClose) {
      clearTimeout(timeoutId)
      timeoutId = setTimeout(close, options.timeout ?? AUTO_CLOSE_TIMEOUT)
    }
  }

  const closeId = (id: string) => {
    if (open.delete(id)) {
      // Match the req's priority so the close can't be sent ahead of it
      adapter.send(setPriority([ClientMessageType.Close, id], options.priority))
    }
  }

  // A relay that drops a long-lived subscription for a reason that might not hold next time — a
  // rate limit, more subscriptions than it allows — leaves the caller with no events and nothing
  // to notice, so ask again. `since` reaches back to the refusal rather than the retry, so the
  // time spent backing off isn't a hole, and an eose clears the count: a relay that served us
  // once and refused later is a fresh problem rather than an escalating one.
  const resubscribe = (id: string) => {
    const retry = retriesById.get(id) || {attempts: 0, since: now()}

    retry.attempts += 1
    retriesById.set(id, retry)

    if (retry.attempts > resubscribeAttempts) {
      if (open.size === 0) {
        close()
      }

      return
    }

    sleep(ms(2 ** retry.attempts)).then(() => {
      if (!closed) {
        open.add(id)
        pending.add(id)
        sendReq(id, catchUpFilter(filtersById.get(id)!, retry.since))
      }
    })
  }

  const close = () => {
    if (closed) return

    closed = true

    if (timeoutId) clearTimeout(timeoutId)

    for (const id of Array.from(open)) {
      closeId(id)
    }

    options.onClose?.()
    adapter.cleanup()
    unsubscribers.map(call)
    deferred.resolve(deduplicateEvents(events))
  }

  const unsubscribers = [
    on(adapter, AdapterEvent.Receive, (message: RelayMessage, url: string) => {
      if (isRelayEvent(message)) {
        const [_, id, event] = message

        if (ids.has(id)) {
          if (tracker.track(event.id, url)) {
            options.onDuplicate?.(event, url)
          } else if (options.context?.repository?.isDeleted(event)) {
            options.onDeleted?.(event, url)
          } else if (!isEventValid(event, url)) {
            options.onInvalid?.(event, url)
          } else if (!matchFilters(options.filters, event)) {
            options.onFiltered?.(event, url)
          } else {
            events.push(event)
            options.onEvent?.(event, url)
          }
        }
      }

      if (isRelayEose(message)) {
        const [_, id] = message

        if (pending.delete(id)) {
          // The relay served this one, so any earlier refusal of it is settled
          retriesById.delete(id)

          // Release the relay's subscription state for this filter as soon as it's
          // done, rather than making it wait on slower filters in the same request
          if (options.autoClose) {
            closeId(id)
          }

          if (pending.size === 0) {
            options.onEose?.(url)

            if (options.autoClose) {
              close()
            }
          }
        }
      }

      if (isRelayClosed(message)) {
        const [_, id, reason] = message

        if (ids.has(id)) {
          pending.delete(id)
          open.delete(id)
          options.onClosed?.(reason, url)

          // A one-shot request is finished either way, and a refusal that won't change on a
          // retry finishes a long-lived one too
          if (options.autoClose || isTerminalReason(reason)) {
            if (open.size === 0) {
              close()
            }
          } else {
            resubscribe(id)
          }
        }
      }
    }),
  ]

  for (const socket of adapter.sockets) {
    unsubscribers.push(
      on(socket, SocketEvent.Status, (status: SocketStatus) => {
        if (![SocketStatus.Open, SocketStatus.Opening].includes(status)) {
          options.onDisconnect?.(socket.url)

          if (options.autoClose) {
            close()
          }
        }
      }),
      // Time spent queued behind other messages isn't the relay's, so the timeout starts over once
      // the relay has the request, alone or merged with others
      on(socket, SocketEvent.Send, (message: ClientMessage) => {
        if (!sent && isClientReq(message) && getSubscriptions(message).some(id => ids.has(id))) {
          sent = true
          startTimeout()
        }
      }),
    )
  }

  // Handle abort signal
  if (options.signal) {
    const signal = options.signal
    signal.addEventListener("abort", close)
    unsubscribers.push(() => signal.removeEventListener("abort", close))
  }

  // Started here too, so a request that never leaves the queue, as on a socket that never opens, still closes
  startTimeout()

  for (const filter of options.filters) {
    const id = `REQ-${randomId().slice(0, 8)}`

    ids.add(id)
    open.add(id)
    pending.add(id)
    filtersById.set(id, filter)
    sendReq(id, filter)
  }

  return deferred
}

export type RequestOptions = BaseRequestOptions & {
  relays: string[]
  filters: Filter[]
  threshold?: number
}

export const request = async (options: RequestOptions) => {
  const closed = new Set<string>()
  const ctrl = new AbortController()
  const relays = new Set(options.relays)
  const tracker = options.tracker || new Tracker()
  const signal = options.signal ? AbortSignal.any([options.signal, ctrl.signal]) : ctrl.signal
  const threshold = options.threshold || 1

  // A one-shot request for known ids is done once it has them all, whichever relays are left
  const cardinality =
    options.autoClose && options.filters.length === 1
      ? getFilterResultCardinality(options.filters[0])
      : undefined

  let count = 0

  if (relays.size !== options.relays.length) {
    console.warn("Non-unique relays passed to request")
  }

  return flatten(
    await Promise.all(
      Array.from(relays).map(relay =>
        requestOne({
          ...options,
          tracker,
          signal,
          relay,
          onEvent: (event: TrustedEvent, url: string) => {
            options.onEvent?.(event, url)

            if (++count === cardinality) {
              ctrl.abort()
            }
          },
          onClose: () => {
            closed.add(relay)

            if (closed.size >= relays.size * threshold) {
              options.onClose?.()
              ctrl.abort()
            }
          },
        }),
      ),
    ),
  )
}

export const load = (options: Omit<RequestOptions, "autoClose">) =>
  request({...options, autoClose: true})
