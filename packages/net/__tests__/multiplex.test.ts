import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {on} from "@welshman/lib"
import {Socket, SocketEvent} from "../src/socket"
import type {SocketPolicy} from "../src/socket"
import {MULTIPLEX_MAX_FILTERS, socketPolicyMultiplex} from "../src/multiplex"
import {
  ClientMessage,
  ClientReq,
  RelayMessage,
  getSubscriptions,
  isClientReq,
  setMultiplex,
  setPriority,
} from "../src/message"

vi.mock("isomorphic-ws", () => {
  const WebSocket = vi.fn(function (this: any) {
    setTimeout(() => this.onopen())
  })

  WebSocket.prototype.send = vi.fn()

  WebSocket.prototype.close = vi.fn(function (this: any) {
    this.onclose()
  })

  return {default: WebSocket}
})

const event = (kind: number) => ({id: `${kind}`, kind, pubkey: "a", created_at: 1})

describe("socketPolicyMultiplex", () => {
  let socket: Socket
  let received: RelayMessage[]

  const makeSocket = (policies: SocketPolicy[] = [socketPolicyMultiplex]) => {
    socket = new Socket("wss://test.relay", policies)
    received = []
    socket.on(SocketEvent.Receive, (message: RelayMessage) => received.push(message))
  }

  // Queue everything up front, then open so it all drains at once
  const drain = async () => {
    socket.attemptToOpen()
    await vi.runAllTimersAsync()
  }

  const written = () =>
    vi.mocked(socket._ws!.send).mock.calls.map(([data]: any[]) => JSON.parse(data) as ClientMessage)

  const wireId = () => written().find(m => m[0] === "REQ")![1] as string

  const relay = async (message: RelayMessage) => {
    socket._ws!.onmessage!({data: JSON.stringify(message)} as any)
    await vi.runAllTimersAsync()
  }

  beforeEach(() => {
    vi.useFakeTimers()
    makeSocket()
  })

  afterEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
    socket.cleanup()
  })

  it("sends a lone subscription as it was asked for", async () => {
    socket.send(["REQ", "a", {kinds: [1]}])
    await drain()

    expect(written()).toEqual([["REQ", "a", {kinds: [1]}]])
  })

  it("sends subscriptions queued together as one, with their filters unioned", async () => {
    socket.send(["REQ", "a", {kinds: [0], authors: ["x"]}])
    socket.send(["REQ", "b", {kinds: [0], authors: ["y"]}])
    socket.send(["REQ", "c", {ids: ["z"]}])
    await drain()

    expect(written()).toEqual([["REQ", wireId(), {kinds: [0], authors: ["x", "y"]}, {ids: ["z"]}]])
  })

  it("hands events only to the subscriptions they match", async () => {
    socket.send(["REQ", "a", {kinds: [1]}])
    socket.send(["REQ", "b", {kinds: [7]}])
    await drain()
    await relay(["EVENT", wireId(), event(7)])

    expect(received).toEqual([["EVENT", "b", event(7)]])
  })

  it("hands eose to every subscription", async () => {
    socket.send(["REQ", "a", {kinds: [1]}])
    socket.send(["REQ", "b", {kinds: [7]}])
    await drain()
    await relay(["EOSE", wireId()])

    expect(received).toEqual([
      ["EOSE", "a"],
      ["EOSE", "b"],
    ])
  })

  it("hands closed to every subscription, and lets the merged one through too", async () => {
    socket.send(["REQ", "a", {kinds: [1]}])
    socket.send(["REQ", "b", {kinds: [7]}])
    await drain()

    const id = wireId()

    await relay(["CLOSED", id, "error: gone"])
    await relay(["EVENT", id, event(1)])

    expect(received).toEqual([
      ["CLOSED", id, "error: gone"],
      ["CLOSED", "a", "error: gone"],
      ["CLOSED", "b", "error: gone"],
      ["EVENT", id, event(1)],
    ])
  })

  it("closes the merged subscription once its last member closes", async () => {
    socket.send(["REQ", "a", {kinds: [1]}])
    socket.send(["REQ", "b", {kinds: [7]}])
    await drain()

    const id = wireId()

    socket.send(["CLOSE", "a"])
    socket.send(["CLOSE", "b"])
    await vi.runAllTimersAsync()

    expect(written().slice(1)).toEqual([["CLOSE", id]])
  })

  it("never sends a merged subscription whose members all close first", async () => {
    socket.send(["REQ", "a", {kinds: [1]}])
    socket.send(["REQ", "b", {kinds: [7]}])
    socket.send(["CLOSE", "a"])
    socket.send(["CLOSE", "b"])
    await drain()

    expect(written()).toEqual([])
  })

  it("drops a member that closes before the merged subscription goes out", async () => {
    socket.send(["REQ", "a", {kinds: [1]}])
    socket.send(["REQ", "b", {authors: ["x"]}])
    socket.send(["CLOSE", "b"])
    await drain()

    expect(written()).toEqual([["REQ", wireId(), {kinds: [1]}]])
  })

  it("narrows the merged subscription to what's left once it has eosed", async () => {
    socket.send(["REQ", "a", {kinds: [1], limit: 10}])
    socket.send(["REQ", "b", {authors: ["x"]}])
    await drain()

    const id = wireId()

    await relay(["EOSE", id])
    vi.setSystemTime(1000_000)
    socket.send(["CLOSE", "b"])
    await vi.runAllTimersAsync()

    expect(written().slice(1)).toEqual([["REQ", id, {kinds: [1], since: 1000}]])
  })

  it("waits for eose before narrowing, so history isn't cut short", async () => {
    socket.send(["REQ", "a", {kinds: [1]}])
    socket.send(["REQ", "b", {authors: ["x"]}])
    await drain()

    const id = wireId()

    socket.send(["CLOSE", "b"])
    await vi.runAllTimersAsync()

    expect(written().slice(1)).toEqual([])

    vi.setSystemTime(1000_000)
    await relay(["EOSE", id])

    expect(written().slice(1)).toEqual([["REQ", id, {kinds: [1], since: 1000}]])
  })

  it("starts another merged subscription past the relay's filter cap", async () => {
    for (let kind = 0; kind <= MULTIPLEX_MAX_FILTERS * 2; kind++) {
      socket.send(["REQ", `s${kind}`, {kinds: [kind], limit: 1}])
    }

    await drain()

    expect(written().map(m => m.length - 2)).toEqual([
      MULTIPLEX_MAX_FILTERS,
      MULTIPLEX_MAX_FILTERS,
      1,
    ])
  })

  it("moves the merged subscription up for a more urgent member", async () => {
    socket.send(["EVENT", {id: "e", kind: 1}] as ClientMessage)
    socket.send(["REQ", "a", {kinds: [1]}])
    socket.send(setPriority(["REQ", "b", {authors: ["x"]}], 10))
    await drain()

    expect(written().map(m => m[0])).toEqual(["REQ", "EVENT"])
  })

  it("sends a subscription marked not to multiplex as it was asked for", async () => {
    socket.send(["REQ", "a", {kinds: [0], authors: ["x"]}])
    socket.send(setMultiplex(["REQ", "b", {kinds: [0], authors: ["y"]}], false))
    socket.send(["REQ", "c", {kinds: [0], authors: ["z"]}])
    await drain()

    const merged = written().find(m => m[1] !== "b")!

    expect(written()).toEqual([
      ["REQ", "b", {kinds: [0], authors: ["y"]}],
      ["REQ", merged[1], {kinds: [0], authors: ["x", "z"]}],
    ])
  })

  it("says which subscriptions a merged subscription carries", async () => {
    const sent: ClientReq[] = []

    socket.on(SocketEvent.Send, (message: ClientMessage) => {
      if (isClientReq(message)) {
        sent.push(message)
      }
    })

    socket.send(["REQ", "a", {kinds: [1]}])
    socket.send(["REQ", "b", {kinds: [7]}])
    socket.send(["REQ", "c", {kinds: [9]}])
    socket.send(["CLOSE", "b"])
    await drain()

    expect(sent.map(getSubscriptions)).toEqual([["a", "c"]])
  })

  it("drops a replay of a merged subscription nobody is left on", async () => {
    socket.send(["REQ", "MUX-gone", {kinds: [1]}])
    await drain()

    expect(written()).toEqual([])
  })

  it("leaves alone what another policy took out of the receive queue", async () => {
    // Stands in for the auth buffer withholding an answer until it replays the REQ
    const withholdEose: SocketPolicy = socket =>
      on(socket, SocketEvent.Receiving, (message: RelayMessage) => {
        if (message[0] === "EOSE") {
          socket._recvQueue.remove(message)
        }
      })

    socket.cleanup()
    makeSocket([withholdEose, socketPolicyMultiplex])
    socket.send(["REQ", "a", {kinds: [1]}])
    socket.send(["REQ", "b", {kinds: [7]}])
    await drain()
    await relay(["EOSE", wireId()])

    expect(received).toEqual([])
  })
})
