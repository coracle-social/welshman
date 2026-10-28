import {on, ms, always, call, randomId, ago, now} from "@welshman/lib"
import {RELAY_JOIN, StampedEvent, SignedEvent, Filter, neverFilter} from "@welshman/util"
import {
  ClientMessage,
  isClientAuth,
  isClientClose,
  isClientEvent,
  isClientReq,
  isClientCount,
  isClientNegOpen,
  isClientNegClose,
  ClientMessageType,
  RelayMessage,
  copyMultiplex,
  copyPriority,
  isRelayOk,
  isRelayEose,
  isRelayEvent,
  isRelayNegMsg,
  isRelayClosed,
  isRelayNegErr,
  isRelayCount,
  matchReason,
  RelayReasonPrefix,
} from "./message.js"
import {Socket, SocketStatus, SocketEvent, SocketPolicy} from "./socket.js"
import {AuthStatus, AuthStateEvent} from "./auth.js"
import {socketPolicyMultiplex} from "./multiplex.js"
import {catchUpFilter} from "./util.js"
import type {Unsubscriber} from "./util.js"

/**
 * Handles auth-related message management:
 * - Remembers messages sent before auth completes so they can be replayed once it succeeds
 * - Withholds the relay's auth-required refusals of those messages from the caller, since the
 *   replay will be answered instead
 * - Hands a withheld answer over if the replay never happens: auth failed, or the message fell
 *   out of the buffer
 * @param socket - a Socket object
 * @return a cleanup function
 */
export const socketPolicyAuthBuffer = (socket: Socket) => {
  const {None, Ok, DeniedSignature, Forbidden} = AuthStatus
  const terminalStatuses = [Ok, DeniedSignature, Forbidden]

  // Messages by req/event id, oldest first. Most relays never ask for auth, so this fills
  // with everything a socket sends; the relay answering a message is what takes it back out.
  const buffer = new Map<string, ClientMessage>()

  // Relay messages kept from the caller because a replay will answer them again
  const withheld = new Map<string, RelayMessage[]>()

  const getId = (message: ClientMessage) =>
    isClientEvent(message) ? message[1].id : (message[1] as string)

  const withhold = (id: string, message: RelayMessage) => {
    socket._recvQueue.remove(message)
    withheld.set(id, [...(withheld.get(id) || []), message])
  }

  // Give the caller whatever the relay told us about a message we are no longer going to replay
  const release = (id: string) => {
    const messages = withheld.get(id) || []

    buffer.delete(id)
    withheld.delete(id)

    for (const message of messages) {
      socket.receive(message)
    }
  }

  const unsubscribers = [
    on(socket, SocketEvent.Sending, (message: ClientMessage) => {
      // Always allow sending auth
      if (isClientAuth(message)) return

      // Always allow sending join requests
      if (isClientEvent(message) && message[1].kind === RELAY_JOIN) return

      // If the auth flow is complete, no need to buffer anymore
      if (terminalStatuses.includes(socket.auth.status)) return

      const isClose = isClientClose(message) || isClientNegClose(message)
      const isOpen =
        isClientReq(message) ||
        isClientCount(message) ||
        isClientEvent(message) ||
        isClientNegOpen(message)

      // A close ends the subscription, and anything else supersedes an earlier copy of itself,
      // as when a subscription is sent again after a reconnect. Anything else (NEG-MSG) belongs
      // to a session that replaying its NEG-OPEN starts over.
      if (isClose || isOpen) {
        const id = getId(message)

        buffer.delete(id)
        withheld.delete(id)

        if (isOpen) {
          buffer.set(id, message)
        }
      }

      while (buffer.size > 1000) {
        release(buffer.keys().next().value!)
      }
    }),
    on(socket, SocketEvent.Receiving, (message: RelayMessage) => {
      const id = message[1] as string

      // Only a message we can replay or answer later may be kept from the caller
      if (buffer.has(id)) {
        const isRefusal =
          ((isRelayClosed(message) || isRelayNegErr(message)) &&
            matchReason(RelayReasonPrefix.AuthRequired, message[2])) ||
          (isRelayOk(message) &&
            !message[2] &&
            matchReason(RelayReasonPrefix.AuthRequired, message[3]))

        if (isRefusal) {
          withhold(id, message)
        } else if (isRelayEose(message) && ![None, Ok].includes(socket.auth.status)) {
          // Wait for the replay's eose, since events may be withheld until we authenticate
          withhold(id, message)
        } else if (
          isRelayClosed(message) ||
          isRelayNegErr(message) ||
          isRelayOk(message) ||
          isRelayCount(message)
        ) {
          // The relay has answered for good, so there is nothing left to replay
          buffer.delete(id)
          withheld.delete(id)
        }
      }
    }),
    on(socket.auth, AuthStateEvent.Status, (status: AuthStatus) => {
      // Send buffered messages when we get successful auth. If auth failed, let the caller
      // hear the refusals we held back.
      if (status === Ok) {
        const messages = Array.from(buffer.values())

        buffer.clear()
        withheld.clear()

        for (const message of messages) {
          socket.send(message)
        }
      } else if (terminalStatuses.includes(status)) {
        for (const id of Array.from(buffer.keys())) {
          release(id)
        }
      }
    }),
  ]

  return () => unsubscribers.forEach(call)
}

/**
 * Drops subscriptions that are closed before they've been sent, along with the close
 * message itself. Besides saving a round trip, this keeps a prioritized close from
 * jumping ahead of its own req, which would leave the subscription open on the relay.
 * @param socket - a Socket object
 * @return a cleanup function
 */
export const socketPolicyCancelUnsent = (socket: Socket) => {
  const unsubscribers = [
    on(socket, SocketEvent.Sending, (message: ClientMessage) => {
      let isSubscription: (message: ClientMessage) => boolean

      if (isClientClose(message)) {
        isSubscription = isClientReq
      } else if (isClientNegClose(message)) {
        isSubscription = isClientNegOpen
      } else {
        return
      }

      const subscription = socket._sendQueue.items.find(
        other => isSubscription(other) && other[1] === message[1],
      )

      // The close is already queued at this point, so drop it along with the req
      if (subscription) {
        socket._sendQueue.remove(subscription)
        socket._sendQueue.remove(message)
      }
    }),
  ]

  return () => unsubscribers.forEach(call)
}

/**
 * Auto-connects a closed socket when a message is sent unless there was a recent error
 * @param socket - a Socket object
 * @return a cleanup function
 */
export const socketPolicyConnectOnSend = (socket: Socket) => {
  let lastError = 0

  const unsubscribers = [
    on(socket, SocketEvent.Status, (newStatus: SocketStatus) => {
      // Keep track of the most recent error
      if (newStatus === SocketStatus.Error) {
        lastError = now()
      }
    }),
    on(socket, SocketEvent.Sending, (message: ClientMessage) => {
      const isClosed = [SocketStatus.Closed, SocketStatus.Error].includes(socket.status)

      // When a new message is sent, make sure the socket is open (unless there was a recent error)
      if (isClosed && lastError < ago(5)) {
        socket.open()
      }
    }),
  ]

  return () => unsubscribers.forEach(call)
}

// How long a socket carrying work sits quiet before we check the relay is still there
const PROBE_IDLE = 30

// How long a socket has to answer after probing
const PROBE_TIMEOUT = 10

// The longest a socket with work outstanding waits between attempts to reach its relay
const RECONNECT_MAX_DELAY = 300

// The relay doing work for us, as opposed to greeting us, refusing us or complaining
const isAnswer = (message: RelayMessage) =>
  isRelayEvent(message) ||
  isRelayEose(message) ||
  isRelayOk(message) ||
  isRelayCount(message) ||
  isRelayNegMsg(message)

/**
 * Owns a socket's lifecycle: closes it once nothing needs it, checks the relay is still there
 * when something does, reopens it, and catches up on what it missed.
 * @param socket - a Socket object
 * @return a cleanup function
 */
export const socketPolicyLifecycle = (socket: Socket) => {
  const pending = new Map<string, ClientMessage>()

  let lastOpen = now()
  let lastActivity = now()
  let lastReceive = now()
  let probeId: string | undefined
  let probedAt = 0
  let attempts = 0
  let reconnecting = false
  let reconnectTimeout: ReturnType<typeof setTimeout> | undefined

  const unsubscribers = [
    on(socket, SocketEvent.Status, (newStatus: SocketStatus) => {
      const isClosed = [SocketStatus.Closed, SocketStatus.Error].includes(newStatus)

      if (newStatus === SocketStatus.Open) {
        lastOpen = now()

        // Whatever opened the socket, a scheduled reconnect has nothing left to do
        clearTimeout(reconnectTimeout)
        reconnectTimeout = undefined

        // Replay on open rather than per attempt, or each failed attempt queues another copy
        if (reconnecting) {
          reconnecting = false

          for (const message of pending.values()) {
            if (isClientReq(message)) {
              const filters = (message.slice(2) as Filter[]).map(filter =>
                catchUpFilter(filter, lastReceive),
              )

              // Rebuilding the message drops its symbols, so carry them over
              socket.send(
                copyMultiplex(copyPriority([...message.slice(0, 2), ...filters], message), message),
              )
            } else {
              socket.send(message)
            }
          }
        }
      }

      // A probe belongs to the connection that was carrying it, not to the next one
      if (isClosed && probeId) {
        pending.delete(probeId)
        probeId = undefined
      }

      // Reopen with work outstanding, backing off so an unreachable relay isn't retried in a loop
      if (isClosed && pending.size && !reconnectTimeout) {
        const backoff = Math.min(RECONNECT_MAX_DELAY, 2 ** attempts - 1)
        const delay = Math.max(0, 5 - (now() - lastOpen), backoff)

        attempts += 1
        reconnecting = true
        reconnectTimeout = setTimeout(() => {
          reconnectTimeout = undefined
          socket.attemptToOpen()
        }, ms(delay))
      }
    }),
    // Forget a subscription once its close is queued, so a reopen can't replay it after the close
    on(socket, SocketEvent.Sending, (message: ClientMessage) => {
      if (isClientClose(message) || isClientNegClose(message)) {
        pending.delete(message[1])
      }
    }),
    on(socket, SocketEvent.Send, (message: ClientMessage) => {
      lastActivity = now()

      if (isClientEvent(message)) {
        pending.set(message[1].id, message)
      }

      if (isClientReq(message) || isClientNegOpen(message)) {
        pending.set(message[1], message)
      }

      if (isClientClose(message) || isClientNegClose(message)) {
        pending.delete(message[1])
      }
    }),
    on(socket, SocketEvent.Receive, (message: RelayMessage) => {
      lastActivity = now()
      lastReceive = now()

      // A relay that only greets us and drops us is not reachable, whatever it said
      if (isAnswer(message)) {
        attempts = 0
      }

      // Any traffic at all proves the relay is there, so retire the probe
      if (probeId) {
        socket.send([ClientMessageType.Close, probeId])
        probeId = undefined
      }

      if (isRelayClosed(message) || isRelayOk(message)) {
        pending.delete(message[1])
      }
    }),
  ]

  const interval = setInterval(() => {
    if (socket.status !== SocketStatus.Open) return

    // Nothing is waiting on this socket, so let it go
    if (pending.size === 0) {
      if (lastActivity < ago(30)) {
        socket.close()
      }

      return
    }

    // Something is waiting, but a device coming back from a suspend can find a socket that only
    // looks open: the relay went away without a close ever firing, so nothing reconnects and
    // every subscription on it is quietly dead. Send a probe request and close if no response.
    if (probeId) {
      if (probedAt < ago(PROBE_TIMEOUT)) {
        socket.close()
      }
    } else if (lastReceive < ago(PROBE_IDLE)) {
      probeId = `PING-${randomId()}`
      probedAt = now()

      socket.send([ClientMessageType.Req, probeId, neverFilter])
    }
  }, 3000)

  return () => {
    unsubscribers.forEach(call)
    clearInterval(interval)
    clearTimeout(reconnectTimeout)
  }
}

export type SocketPolicyAuthOptions = {
  sign: (event: StampedEvent) => Promise<SignedEvent>
  shouldAuth?: (socket: Socket) => boolean
  // Notifies when shouldAuth's inputs change, so a challenge it declined can be answered later.
  recheck?: {subscribe: (run: () => void) => Unsubscriber}
}

/**
 * Factory function for a policy which may authenticate the socket
 * @param options - SocketPolicyAuthOptions object
 * @return a socket policy
 */
export const makeSocketPolicyAuth = (options: SocketPolicyAuthOptions) => (socket: Socket) => {
  const shouldAuth = options.shouldAuth || always(true)

  const attemptAuth = () => {
    if (socket.auth.status === AuthStatus.Requested && shouldAuth(socket)) {
      socket.auth.doAuth(options.sign)
    }
  }

  const unsubscribers = [on(socket.auth, AuthStateEvent.Status, attemptAuth)]

  if (options.recheck) {
    unsubscribers.push(options.recheck.subscribe(attemptAuth))
  }

  return () => {
    unsubscribers.forEach(call)
  }
}

export type SocketPolicyRefusalsOptions = {
  onAllowed: (socket: Socket) => void
  onRefused: (socket: Socket, reason: string) => void
}

/**
 * Factory function for a policy which reports how the relay answers each request and publish:
 * allowed when it serves one, refused when it turns one away as "restricted:" or "blocked:"
 * (NIP-01's reasons for lacking access). Other failures report nothing, including an
 * auth-required refusal, since the message is sent again once auth completes.
 * @param options - SocketPolicyRefusalsOptions object
 * @return a socket policy
 */
export const makeSocketPolicyRefusals =
  (options: SocketPolicyRefusalsOptions) => (socket: Socket) => {
    const pending = new Set<string>()

    const allow = (id: string) => {
      if (pending.delete(id)) {
        options.onAllowed(socket)
      }
    }

    const fail = (id: string, reason = "") => {
      const refused =
        matchReason(RelayReasonPrefix.Restricted, reason) ||
        matchReason(RelayReasonPrefix.Blocked, reason)

      if (pending.delete(id) && refused) {
        options.onRefused(socket, reason)
      }
    }

    const unsubscribers = [
      on(socket, SocketEvent.Send, (message: ClientMessage) => {
        if (isClientReq(message) || isClientNegOpen(message)) {
          pending.add(message[1])
        }

        if (isClientEvent(message)) {
          pending.add(message[1].id)
        }

        if (isClientClose(message) || isClientNegClose(message)) {
          pending.delete(message[1])
        }
      }),
      on(socket, SocketEvent.Receive, (message: RelayMessage) => {
        if (isRelayEose(message) || isRelayNegMsg(message)) {
          allow(message[1])
        }

        if (isRelayOk(message)) {
          const [, id, ok, reason] = message

          if (ok) {
            allow(id)
          } else {
            fail(id, reason)
          }
        }

        if (isRelayClosed(message) || isRelayNegErr(message)) {
          fail(message[1], message[2])
        }
      }),
    ]

    return () => {
      unsubscribers.forEach(call)
    }
  }

// Multiplex runs after the policies that take messages back out of the queues
export const defaultSocketPolicies: SocketPolicy[] = [
  socketPolicyAuthBuffer,
  socketPolicyCancelUnsent,
  socketPolicyMultiplex,
  socketPolicyConnectOnSend,
  socketPolicyLifecycle,
]
