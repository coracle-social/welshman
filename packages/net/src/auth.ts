import EventEmitter from "events"
import {on, poll, call, tryCatch} from "@welshman/lib"
import {SignedEvent, StampedEvent} from "@welshman/util"
import {makeRelayAuth} from "@welshman/util"
import {isRelayAuth, isClientAuth, isRelayOk, RelayMessage} from "./message.js"
import {Socket, SocketStatus, SocketEvent} from "./socket.js"
import {Unsubscriber} from "./util.js"

export enum AuthStatus {
  None = "none",
  Requested = "requested",
  PendingSignature = "pending_signature",
  DeniedSignature = "denied_signature",
  PendingResponse = "pending_response",
  Forbidden = "forbidden",
  Ok = "ok",
}

export type AuthResult = {
  ok: boolean
  status: AuthStatus
  reason?: string
}

export enum AuthStateEvent {
  Status = "status",
}

export type AuthStateEvents = {
  [AuthStateEvent.Status]: (status: AuthStatus) => void
}

type Sign = (event: StampedEvent) => Promise<SignedEvent>

export class AuthState extends EventEmitter {
  challenge: string | undefined
  request: string | undefined
  details: string | undefined
  status = AuthStatus.None
  _unsubscribers: Unsubscriber[] = []

  constructor(readonly socket: Socket) {
    super()

    this._unsubscribers.push(
      on(socket, SocketEvent.Receiving, (message: RelayMessage) => {
        if (isRelayOk(message)) {
          const [_, id, ok, details] = message

          if (id === this.request) {
            this.details = details

            if (ok) {
              this.setStatus(AuthStatus.Ok)
            } else {
              this.setStatus(AuthStatus.Forbidden)
            }
          }
        }

        if (isRelayAuth(message)) {
          const [_, challenge] = message

          // Sometimes relays send the same challenge multiple times, no need to
          // respond to it twice
          if (challenge !== this.challenge) {
            this.challenge = challenge
            this.request = undefined
            this.details = undefined
            this.setStatus(AuthStatus.Requested)
          }
        }
      }),
      on(socket, SocketEvent.Sending, (message: RelayMessage) => {
        if (isClientAuth(message)) {
          this.setStatus(AuthStatus.PendingResponse)
        }
      }),
      on(socket, SocketEvent.Status, (status: SocketStatus) => {
        if (status === SocketStatus.Closed || status === SocketStatus.Error) {
          this.challenge = undefined
          this.request = undefined
          this.details = undefined
          this.setStatus(AuthStatus.None)
        }
      }),
    )
  }

  setStatus(status: AuthStatus) {
    this.status = status
    this.emit(AuthStateEvent.Status, status)
  }

  async doAuth(sign: Sign) {
    if (!this.challenge) {
      throw new Error("Attempted to authenticate with no challenge")
    }

    if (this.status !== AuthStatus.Requested) {
      throw new Error(`Attempted to authenticate when auth is already ${this.status}`)
    }

    const challenge = this.challenge

    this.setStatus(AuthStatus.PendingSignature)

    const template = makeRelayAuth(this.socket.url, challenge)
    const event = await tryCatch(
      () => sign(template),
      e => console.error("Failed to sign auth event", e),
    )

    if (event) {
      // If a new challenge arrived while signing, our signature is stale, so
      // abort rather than responding to an obsolete challenge
      if (this.challenge !== challenge) {
        return
      }

      this.request = event.id
      this.socket.send(["AUTH", event])
    } else {
      this.setStatus(AuthStatus.DeniedSignature)
    }
  }

  // Opens the socket and answers the relay's challenge, answering again if an earlier answer
  // failed. Resolves once the relay accepts or refuses, or it never challenges, or `signal` aborts.
  async authenticate(sign: Sign, signal: AbortSignal): Promise<AuthResult> {
    this.socket.attemptToOpen()

    await poll({signal, condition: () => this.socket.status !== SocketStatus.Opening})

    // Some relays challenge as soon as the socket opens, and others only once a request needs it.
    if (this.socket.status === SocketStatus.Open && !this.challenge) {
      await poll({
        signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
        condition: () => Boolean(this.challenge),
      })
    }

    if (
      this.challenge &&
      [AuthStatus.Forbidden, AuthStatus.DeniedSignature].includes(this.status)
    ) {
      this.request = undefined
      this.details = undefined
      this.setStatus(AuthStatus.Requested)
    }

    if (this.status === AuthStatus.Requested) {
      this.doAuth(sign)
    }

    // A socket that closes mid-way drops its challenge, which ends the wait too.
    await poll({
      signal,
      condition: () =>
        !this.challenge ||
        [AuthStatus.Ok, AuthStatus.Forbidden, AuthStatus.DeniedSignature].includes(this.status),
    })

    const ok =
      this.socket.status === SocketStatus.Open &&
      [AuthStatus.None, AuthStatus.Ok].includes(this.status)

    return {ok, status: this.status, reason: this.details}
  }

  cleanup() {
    this.removeAllListeners()
    this._unsubscribers.forEach(call)
  }
}
