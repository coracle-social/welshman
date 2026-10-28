import {call, now, on, randomId} from "@welshman/lib"
import {matchFilters, unionFilters} from "@welshman/util"
import type {Filter} from "@welshman/util"
import {
  ClientMessageType,
  RelayMessageType,
  getMultiplex,
  getPriority,
  isClientClose,
  isClientReq,
  isRelayClosed,
  isRelayEose,
  isRelayEvent,
  setPriority,
  setSubscriptions,
} from "./message.js"
import type {ClientClose, ClientMessage, ClientReq, RelayMessage} from "./message.js"
import {Socket, SocketEvent} from "./socket.js"
import {catchUpFilter} from "./util.js"

// NIP-11 `max_filters` is commonly ten
export const MULTIPLEX_MAX_FILTERS = 10

const MERGED_PREFIX = "MUX-"

type Merged = {
  id: string
  message: ClientReq
  members: Map<string, Filter[]>
  status: "queued" | "sent" | "eosed"
  stale: boolean
  narrowing?: ClientReq
}

const getFilters = ([, , ...filters]: ClientReq) => filters

const setFilters = (req: ClientReq, filters: Filter[]) => {
  req.splice(2, Infinity, ...filters)
}

const getMemberFilters = (merged: Merged) => Array.from(merged.members.values()).flat()

const fits = (filters: Filter[]) => unionFilters(filters).length <= MULTIPLEX_MAX_FILTERS

/**
 * Sends subscriptions that wait in a socket's queue together as one merged REQ, so requests made
 * at the same time use one of the relay's subscriptions rather than one each, and hands the
 * relay's answers back out under each subscription's own id. Merged REQs are pushed onto the
 * queue rather than sent, so the auth buffer keeps the original REQs to replay. Leave it out of a
 * pool's socket policies to send every subscription as it was asked for, or mark a single REQ with
 * `setMultiplex(req, false)` (a request's `multiplex: false`) to send just that one as it was.
 * @param socket - a Socket object
 * @return a cleanup function
 */
export const socketPolicyMultiplex = (socket: Socket) => {
  const queue = socket._sendQueue
  const mergedById = new Map<string, Merged>()
  const mergedByMember = new Map<string, Merged>()

  // A REQ going out as it was asked for, which the next one can still join while it waits
  let candidate: ClientReq | undefined

  // The queued merged REQ that later REQs join
  let open: Merged | undefined

  const isSending = (message: ClientMessage) => queue.items.includes(message)

  // Receiving fires as a message is pushed, so it is almost always the last one in the queue
  const isReceiving = (message: RelayMessage) => socket._recvQueue.items.lastIndexOf(message) !== -1

  const takeBack = (message: RelayMessage) => {
    const items = socket._recvQueue.items

    if (items[items.length - 1] === message) {
      items.pop()
    } else {
      socket._recvQueue.remove(message)
    }
  }

  // A merged REQ asks for what its members ask for, and says whose it is so each can tell it went out
  const refresh = (merged: Merged) => {
    setFilters(merged.message, unionFilters(getMemberFilters(merged)))
    setSubscriptions(merged.message, Array.from(merged.members.keys()))
  }

  const join = (merged: Merged, req: ClientReq) => {
    queue.remove(req)
    merged.members.set(req[1], getFilters(req))
    mergedByMember.set(req[1], merged)
    refresh(merged)

    // The queue orders on push, so a more urgent member moves the merged REQ up
    if (getPriority(req) > getPriority(merged.message)) {
      queue.remove(merged.message)
      queue.push(setPriority(merged.message, getPriority(req)))
    }
  }

  const merge = (reqs: ClientReq[]) => {
    const id = `${MERGED_PREFIX}${randomId().slice(0, 8)}`
    const message = setPriority<ClientReq>([ClientMessageType.Req, id], getPriority(reqs[0]))
    const merged: Merged = {id, message, members: new Map(), status: "queued", stale: false}

    mergedById.set(id, merged)
    queue.push(message)

    for (const req of reqs) {
      join(merged, req)
    }

    return merged
  }

  const forget = (merged: Merged) => {
    mergedById.delete(merged.id)

    for (const id of merged.members.keys()) {
      mergedByMember.delete(id)
    }

    if (merged.narrowing) {
      queue.remove(merged.narrowing)
    }

    if (open === merged) {
      open = undefined
    }
  }

  // A REQ under the same id replaces the relay's subscription, and catching up skips its history
  const narrow = (merged: Merged) => {
    const filters = unionFilters(getMemberFilters(merged)).map(f => catchUpFilter(f, now()))

    merged.stale = false

    if (merged.narrowing && isSending(merged.narrowing)) {
      setFilters(merged.narrowing, filters)
    } else {
      merged.narrowing = [ClientMessageType.Req, merged.id, ...filters]
      queue.push(merged.narrowing)
    }
  }

  const leave = (id: string) => {
    const merged = mergedByMember.get(id)

    if (merged) {
      merged.members.delete(id)
      mergedByMember.delete(id)

      if (merged.members.size === 0) {
        forget(merged)

        if (merged.status === "queued") {
          queue.remove(merged.message)
        } else {
          queue.push([ClientMessageType.Close, merged.id])
        }
      } else if (merged.status === "queued") {
        refresh(merged)
      } else if (merged.status === "eosed") {
        narrow(merged)
      } else {
        // Narrowing before eose would cut short the history the rest are still receiving
        merged.stale = true
      }
    }
  }

  const onReq = (req: ClientReq) => {
    if (req[1].startsWith(MERGED_PREFIX)) {
      // A replay of a merged REQ, which is dropped once nobody is left on it
      if (!mergedById.has(req[1])) {
        queue.remove(req)
      }
    } else {
      const filters = getFilters(req)

      // A REQ under an id that's already open replaces it
      leave(req[1])

      // One marked to go out as it was neither joins a merged REQ nor waits for one to join it
      if (getMultiplex(req)) {
        if (open && fits([...getMemberFilters(open), ...filters])) {
          join(open, req)
        } else if (
          candidate &&
          isSending(candidate) &&
          fits([...getFilters(candidate), ...filters])
        ) {
          open = merge([candidate, req])
          candidate = undefined
        } else {
          candidate = req
        }
      }
    }
  }

  const onClose = (close: ClientClose) => {
    if (mergedByMember.has(close[1])) {
      queue.remove(close)
      leave(close[1])
    }
  }

  const onSend = (message: ClientMessage) => {
    const merged = isClientReq(message) ? mergedById.get(message[1]) : undefined

    if (message === candidate) {
      candidate = undefined
    }

    if (merged && message === merged.message) {
      merged.status = "sent"

      if (open === merged) {
        open = undefined
      }
    }

    if (merged && message === merged.narrowing) {
      merged.narrowing = undefined
    }
  }

  const onReceiving = (message: RelayMessage) => {
    const merged = mergedById.get(message[1] as string)

    // The auth buffer takes back a refusal it means to have answered again, so leave that alone
    if (merged && isReceiving(message)) {
      if (isRelayEvent(message)) {
        takeBack(message)

        for (const [id, filters] of merged.members) {
          if (matchFilters(filters, message[2])) {
            socket.receive([RelayMessageType.Event, id, message[2]])
          }
        }
      }

      if (isRelayEose(message)) {
        takeBack(message)
        merged.status = "eosed"

        if (merged.stale) {
          narrow(merged)
        }

        for (const id of merged.members.keys()) {
          socket.receive([RelayMessageType.Eose, id])
        }
      }

      // Left in the queue, so the policies that counted the merged REQ out see it come back
      if (isRelayClosed(message)) {
        forget(merged)

        for (const id of merged.members.keys()) {
          socket.receive([RelayMessageType.Closed, id, message[2]])
        }
      }
    }
  }

  const unsubscribers = [
    on(socket, SocketEvent.Sending, (message: ClientMessage) => {
      // Another policy may already have taken it back out, as cancel-unsent does
      if (isSending(message)) {
        if (isClientReq(message)) {
          onReq(message)
        }

        if (isClientClose(message)) {
          onClose(message)
        }
      }
    }),
    on(socket, SocketEvent.Send, onSend),
    on(socket, SocketEvent.Receiving, onReceiving),
  ]

  return () => unsubscribers.forEach(call)
}
