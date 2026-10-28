import {describe, expect, it, vi, beforeEach, afterEach} from "vitest"
import {Nip01Signer} from "@welshman/signer"
import {makeEvent} from "@welshman/util"
import {ClientMessageType} from "../src/message"
import {MockAdapter, SocketAdapter} from "../src/adapter"
import {Socket} from "../src/socket"
import {requestOne, request, AUTO_CLOSE_TIMEOUT} from "../src/request"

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

describe("requestOne", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("everything basically works", async () => {
    let id
    const sendSpy = vi.fn(m => {
      if (m[0] === "REQ") {
        id = m[1]
      }
    })
    const adapter = new MockAdapter("1", sendSpy)
    const ctrl = new AbortController()
    const duplicateSpy = vi.fn()
    const invalidSpy = vi.fn()
    const filteredSpy = vi.fn()
    const eventSpy = vi.fn()
    const eoseSpy = vi.fn()
    const closeSpy = vi.fn()

    requestOne({
      relay: "whatever",
      filters: [{kinds: [1]}],
      context: {getAdapter: () => adapter},
      signal: ctrl.signal,
      onDuplicate: duplicateSpy,
      onInvalid: invalidSpy,
      onFiltered: filteredSpy,
      onEvent: eventSpy,
      onEose: eoseSpy,
      onClose: closeSpy,
    })

    await vi.runAllTimersAsync()

    expect(sendSpy).toHaveBeenCalledWith([ClientMessageType.Req, id, {kinds: [1]}])

    const signer = Nip01Signer.ephemeral()
    const event1 = await signer.sign(makeEvent(1))
    const event2 = await signer.sign(makeEvent(7))
    const event3 = makeEvent(1)

    adapter.receive(["EVENT", id, event1])
    adapter.receive(["EVENT", id, event2])
    adapter.receive(["EVENT", id, event1])
    adapter.receive(["EVENT", id, event3])

    await vi.runAllTimersAsync()

    expect(duplicateSpy).toHaveBeenCalledWith(event1, "1")
    expect(filteredSpy).toHaveBeenCalledWith(event2, "1")
    expect(invalidSpy).toHaveBeenCalledWith(event3, "1")
    expect(eventSpy).toHaveBeenCalledWith(event1, "1")
    expect(eoseSpy).toHaveBeenCalledTimes(0)

    adapter.receive(["EOSE", id])

    expect(eoseSpy).toHaveBeenCalledTimes(1)

    ctrl.abort()

    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it("closes each subscription id as soon as it eoses", async () => {
    const ids: string[] = []
    const sendSpy = vi.fn(m => {
      if (m[0] === "REQ") {
        ids.push(m[1])
      }
    })
    const adapter = new MockAdapter("1", sendSpy)
    const eoseSpy = vi.fn()
    const closeSpy = vi.fn()

    requestOne({
      relay: "whatever",
      filters: [{kinds: [1]}, {kinds: [7]}],
      context: {getAdapter: () => adapter},
      autoClose: true,
      onEose: eoseSpy,
      onClose: closeSpy,
    })

    // Don't run all timers — that would trip the 30 second auto-close fallback
    await vi.advanceTimersByTimeAsync(0)

    const [id1, id2] = ids

    // The fast filter releases its subscription without waiting on the slow one
    adapter.receive(["EOSE", id1])

    expect(sendSpy).toHaveBeenCalledWith([ClientMessageType.Close, id1])
    expect(sendSpy).not.toHaveBeenCalledWith([ClientMessageType.Close, id2])
    expect(eoseSpy).toHaveBeenCalledTimes(0)
    expect(closeSpy).toHaveBeenCalledTimes(0)

    adapter.receive(["EOSE", id2])

    expect(sendSpy).toHaveBeenCalledWith([ClientMessageType.Close, id2])
    expect(eoseSpy).toHaveBeenCalledTimes(1)
    expect(closeSpy).toHaveBeenCalledTimes(1)

    // Neither id gets closed twice
    expect(sendSpy.mock.calls.filter(([m]) => m[0] === ClientMessageType.Close)).toHaveLength(2)
  })

  it("clears the auto-close fallback once the request is closed", async () => {
    const ids: string[] = []
    const sendSpy = vi.fn(m => {
      if (m[0] === "REQ") {
        ids.push(m[1])
      }
    })
    const adapter = new MockAdapter("1", sendSpy)

    requestOne({
      relay: "whatever",
      filters: [{kinds: [1]}],
      context: {getAdapter: () => adapter},
      autoClose: true,
    })

    await vi.advanceTimersByTimeAsync(0)

    expect(vi.getTimerCount()).toBe(1)

    adapter.receive(["EOSE", ids[0]])

    await vi.advanceTimersByTimeAsync(0)

    expect(vi.getTimerCount()).toBe(0)
  })

  it("auto-closes a relay that never eoses, even when the caller passed a signal", async () => {
    const adapter = new MockAdapter("1", vi.fn())
    const ctrl = new AbortController()
    const closeSpy = vi.fn()

    requestOne({
      relay: "whatever",
      filters: [{kinds: [1]}],
      context: {getAdapter: () => adapter},
      signal: ctrl.signal,
      autoClose: true,
      onClose: closeSpy,
    })

    await vi.advanceTimersByTimeAsync(AUTO_CLOSE_TIMEOUT - 1)

    expect(closeSpy).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)

    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("closes at the caller's timeout", async () => {
    const adapter = new MockAdapter("1", vi.fn())
    const closeSpy = vi.fn()

    requestOne({
      relay: "whatever",
      filters: [{kinds: [1]}],
      context: {getAdapter: () => adapter},
      autoClose: true,
      timeout: 1000,
      onClose: closeSpy,
    })

    await vi.advanceTimersByTimeAsync(999)

    expect(closeSpy).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)

    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it("counts the timeout from when the relay is asked, not from when the request was queued", async () => {
    const socket = new Socket("wss://test.relay", [])
    const closeSpy = vi.fn()

    requestOne({
      relay: socket.url,
      filters: [{kinds: [1]}],
      context: {getAdapter: () => new SocketAdapter(socket)},
      autoClose: true,
      timeout: 1000,
      onClose: closeSpy,
    })

    await vi.advanceTimersByTimeAsync(500)

    // The socket's queue sends its first batch a beat after opening, at about 600ms
    socket.attemptToOpen()

    await vi.advanceTimersByTimeAsync(1000)

    expect(closeSpy).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(200)

    expect(closeSpy).toHaveBeenCalledTimes(1)

    socket.cleanup()
  })

  it("still closes at the timeout when the request never leaves the queue", async () => {
    const socket = new Socket("wss://test.relay", [])
    const closeSpy = vi.fn()

    requestOne({
      relay: socket.url,
      filters: [{kinds: [1]}],
      context: {getAdapter: () => new SocketAdapter(socket)},
      autoClose: true,
      timeout: 1000,
      onClose: closeSpy,
    })

    await vi.advanceTimersByTimeAsync(1000)

    expect(closeSpy).toHaveBeenCalledTimes(1)

    socket.cleanup()
  })

  it("keeps subscriptions open past eose when not auto-closing", async () => {
    const ids: string[] = []
    const sendSpy = vi.fn(m => {
      if (m[0] === "REQ") {
        ids.push(m[1])
      }
    })
    const adapter = new MockAdapter("1", sendSpy)
    const ctrl = new AbortController()
    const eoseSpy = vi.fn()

    requestOne({
      relay: "whatever",
      filters: [{kinds: [1]}, {kinds: [7]}],
      context: {getAdapter: () => adapter},
      signal: ctrl.signal,
      onEose: eoseSpy,
    })

    await vi.runAllTimersAsync()

    adapter.receive(["EOSE", ids[0]])
    adapter.receive(["EOSE", ids[1]])

    expect(eoseSpy).toHaveBeenCalledTimes(1)
    expect(sendSpy).not.toHaveBeenCalledWith([ClientMessageType.Close, ids[0]])
    expect(sendSpy).not.toHaveBeenCalledWith([ClientMessageType.Close, ids[1]])

    ctrl.abort()

    expect(sendSpy).toHaveBeenCalledWith([ClientMessageType.Close, ids[0]])
    expect(sendSpy).toHaveBeenCalledWith([ClientMessageType.Close, ids[1]])
  })

  it("does not ask again for a dropped subscription unless told to", async () => {
    const ids: string[] = []
    const sendSpy = vi.fn(m => {
      if (m[0] === "REQ") {
        ids.push(m[1])
      }
    })
    const adapter = new MockAdapter("1", sendSpy)
    const ctrl = new AbortController()
    const closeSpy = vi.fn()

    requestOne({
      relay: "whatever",
      filters: [{kinds: [1], limit: 0}],
      context: {getAdapter: () => adapter},
      signal: ctrl.signal,
      onClose: closeSpy,
    })

    await vi.runAllTimersAsync()

    adapter.receive(["CLOSED", ids[0], "error: too many concurrent REQs"])

    await vi.runAllTimersAsync()

    expect(ids).toHaveLength(1)
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it("asks again for a live subscription the relay dropped, catching up on the gap", async () => {
    const ids: string[] = []
    const sendSpy = vi.fn(m => {
      if (m[0] === "REQ") {
        ids.push(m[1])
      }
    })
    const adapter = new MockAdapter("1", sendSpy)
    const ctrl = new AbortController()
    const closeSpy = vi.fn()

    requestOne({
      relay: "whatever",
      filters: [{kinds: [1], limit: 0}],
      context: {getAdapter: () => adapter},
      signal: ctrl.signal,
      resubscribeAttempts: 5,
      onClose: closeSpy,
    })

    await vi.runAllTimersAsync()

    // Hitting the relay's cap on open subscriptions says nothing about the next attempt
    adapter.receive(["CLOSED", ids[0], "error: too many concurrent REQs"])

    await vi.runAllTimersAsync()

    // Same id, so the relay replaces the subscription rather than accumulating one. limit 0 is
    // gone and the window reaches back to the refusal, so the backoff isn't a hole.
    expect(sendSpy).toHaveBeenCalledWith([
      ClientMessageType.Req,
      ids[0],
      {kinds: [1], since: expect.any(Number)},
    ])

    // The request is still live rather than resolved out from under the caller
    expect(closeSpy).not.toHaveBeenCalled()

    ctrl.abort()
  })

  it("gives up on a refusal that asking again won't change", async () => {
    const ids: string[] = []
    const sendSpy = vi.fn(m => {
      if (m[0] === "REQ") {
        ids.push(m[1])
      }
    })
    const adapter = new MockAdapter("1", sendSpy)
    const ctrl = new AbortController()
    const closeSpy = vi.fn()

    requestOne({
      relay: "whatever",
      filters: [{kinds: [1], limit: 0}],
      context: {getAdapter: () => adapter},
      signal: ctrl.signal,
      resubscribeAttempts: 5,
      onClose: closeSpy,
    })

    await vi.runAllTimersAsync()

    adapter.receive(["CLOSED", ids[0], "restricted: not a member of this group"])

    await vi.runAllTimersAsync()

    expect(ids).toHaveLength(1)
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it("stops asking after a bounded number of refusals", async () => {
    const ids: string[] = []
    const sendSpy = vi.fn(m => {
      if (m[0] === "REQ") {
        ids.push(m[1])
      }
    })
    const adapter = new MockAdapter("1", sendSpy)
    const ctrl = new AbortController()
    const closeSpy = vi.fn()

    requestOne({
      relay: "whatever",
      filters: [{kinds: [1], limit: 0}],
      context: {getAdapter: () => adapter},
      signal: ctrl.signal,
      resubscribeAttempts: 5,
      onClose: closeSpy,
    })

    await vi.runAllTimersAsync()

    // A relay that refuses every time shouldn't be asked forever
    for (let attempt = 0; attempt < 10; attempt++) {
      adapter.receive(["CLOSED", ids[0], "rate-limited: slow down"])
      await vi.runAllTimersAsync()
    }

    // The first ask plus the five it was given
    expect(ids).toHaveLength(6)
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it("treats a refusal after a served subscription as a fresh problem", async () => {
    const ids: string[] = []
    const sendSpy = vi.fn(m => {
      if (m[0] === "REQ") {
        ids.push(m[1])
      }
    })
    const adapter = new MockAdapter("1", sendSpy)
    const ctrl = new AbortController()
    const closeSpy = vi.fn()

    requestOne({
      relay: "whatever",
      filters: [{kinds: [1], limit: 0}],
      context: {getAdapter: () => adapter},
      signal: ctrl.signal,
      resubscribeAttempts: 5,
      onClose: closeSpy,
    })

    await vi.runAllTimersAsync()

    // Refuse, retry, then serve it — which settles the count, so the next refusal starts over
    // rather than counting toward a limit reached hours ago
    for (let round = 0; round < 4; round++) {
      adapter.receive(["CLOSED", ids[ids.length - 1], "rate-limited: slow down"])
      await vi.runAllTimersAsync()
      adapter.receive(["EOSE", ids[ids.length - 1]])
    }

    expect(ids).toHaveLength(5)
    expect(closeSpy).not.toHaveBeenCalled()

    ctrl.abort()
  })
})

describe("request", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("everything basically works", async () => {
    let id1, id2
    const send1Spy = vi.fn(m => {
      if (m[0] === "REQ") {
        id1 = m[1]
      }
    })
    const adapter1 = new MockAdapter("1", send1Spy)
    const send2Spy = vi.fn(m => {
      if (m[0] === "REQ") {
        id2 = m[1]
      }
    })
    const adapter2 = new MockAdapter("2", send2Spy)
    const ctrl = new AbortController()
    const duplicateSpy = vi.fn()
    const invalidSpy = vi.fn()
    const filteredSpy = vi.fn()
    const eventSpy = vi.fn()
    const eoseSpy = vi.fn()
    const closeSpy = vi.fn()

    request({
      relays: ["1", "2"],
      filters: [{kinds: [1]}],
      signal: ctrl.signal,
      context: {
        getAdapter: (url: string) => (url === "1" ? adapter1 : adapter2),
      },
      onDuplicate: duplicateSpy,
      onInvalid: invalidSpy,
      onFiltered: filteredSpy,
      onEvent: eventSpy,
      onEose: eoseSpy,
      onClose: closeSpy,
    })

    await vi.runAllTimersAsync()

    expect(send1Spy).toHaveBeenCalledWith([ClientMessageType.Req, id1, {kinds: [1]}])
    expect(send2Spy).toHaveBeenCalledWith([ClientMessageType.Req, id2, {kinds: [1]}])

    const signer = Nip01Signer.ephemeral()
    const event1 = await signer.sign(makeEvent(1))
    const event2 = await signer.sign(makeEvent(7))
    const event3 = makeEvent(1)
    const event4 = await signer.sign(makeEvent(1))

    adapter1.receive(["EVENT", id1, event1])
    adapter1.receive(["EVENT", id1, event2])
    adapter1.receive(["EVENT", id1, event3])
    adapter2.receive(["EVENT", id2, event1])
    adapter2.receive(["EVENT", id2, event4])

    await vi.runAllTimersAsync()

    expect(duplicateSpy).toHaveBeenCalledWith(event1, "2")
    expect(filteredSpy).toHaveBeenCalledWith(event2, "1")
    expect(invalidSpy).toHaveBeenCalledWith(event3, "1")
    expect(eventSpy).toHaveBeenCalledWith(event1, "1")
    expect(eoseSpy).toHaveBeenCalledTimes(0)

    adapter1.receive(["EOSE", id1])
    adapter2.receive(["EOSE", id2])

    expect(eoseSpy).toHaveBeenCalledTimes(2)

    ctrl.abort()

    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it("resolves when a relay takes the socket and answers nothing", async () => {
    const adapter1 = new MockAdapter("1", vi.fn())
    let id2
    const send2Spy = vi.fn(m => {
      if (m[0] === "REQ") {
        id2 = m[1]
      }
    })
    const adapter2 = new MockAdapter("2", send2Spy)
    const closeSpy = vi.fn()
    const resolved = vi.fn()

    request({
      relays: ["1", "2"],
      filters: [{kinds: [1]}],
      autoClose: true,
      context: {
        getAdapter: (url: string) => (url === "1" ? adapter1 : adapter2),
      },
      onClose: closeSpy,
    }).then(resolved)

    await vi.advanceTimersByTimeAsync(0)

    // The second relay answers; the first never does
    adapter2.receive(["EOSE", id2])

    await vi.advanceTimersByTimeAsync(AUTO_CLOSE_TIMEOUT - 1)

    expect(closeSpy).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)

    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(resolved).toHaveBeenCalledTimes(1)
  })

  it("ends a one-shot request for known ids once it has them all", async () => {
    let id1
    const adapter1 = new MockAdapter("1", m => {
      if (m[0] === "REQ") {
        id1 = m[1]
      }
    })
    const adapter2 = new MockAdapter("2", vi.fn())
    const signer = Nip01Signer.ephemeral()
    const event = await signer.sign(makeEvent(1))
    const closeSpy = vi.fn()

    const result = request({
      relays: ["1", "2"],
      filters: [{ids: [event.id]}],
      autoClose: true,
      context: {getAdapter: (url: string) => (url === "1" ? adapter1 : adapter2)},
      onClose: closeSpy,
    })

    adapter1.receive(["EVENT", id1, event])

    expect(await result).toEqual([event])
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })
})
