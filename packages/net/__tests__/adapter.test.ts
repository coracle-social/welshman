import {describe, expect, it, vi, beforeEach, afterEach} from "vitest"
import {makeEvent, prep, getPubkey, makeSecret} from "@welshman/util"
import {MemoryRepository} from "@welshman/store"
import {
  AdapterEvent,
  SocketAdapter,
  LocalAdapter,
  LOCAL_RELAY_URL,
  getAdapter,
} from "../src/adapter"
import {ClientMessage, RelayMessage} from "../src/message"
import {Socket, SocketEvent} from "../src/socket"
import {Pool} from "../src/pool"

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

describe("SocketAdapter", () => {
  let socket: Socket
  let adapter: SocketAdapter

  beforeEach(() => {
    vi.useFakeTimers()
    socket = new Socket("wss://test.relay")
    adapter = new SocketAdapter(socket)
  })

  afterEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
    socket.cleanup()
    adapter.cleanup()
  })

  it("should initialize with correct socket", () => {
    expect(adapter.socket).toBe(socket)
    expect(adapter.urls).toEqual(["wss://test.relay"])
    expect(adapter.sockets).toEqual([socket])
  })

  it("should forward received messages", () => {
    const receiveSpy = vi.fn()
    adapter.on(AdapterEvent.Receive, receiveSpy)

    const message: RelayMessage = ["EVENT", "123", {id: "123", kind: 1}]
    socket.emit(SocketEvent.Receive, message, "wss://test.relay")

    expect(receiveSpy).toHaveBeenCalledWith(message, "wss://test.relay")
  })

  it("should send messages to socket", () => {
    const sendSpy = vi.spyOn(socket, "send")
    const message: ClientMessage = ["EVENT", {id: "123", kind: 1}]
    adapter.send(message)

    expect(sendSpy).toHaveBeenCalledWith(message)
  })

  it("should cleanup properly", () => {
    const removeListenersSpy = vi.spyOn(adapter, "removeAllListeners")
    adapter.cleanup()
    expect(removeListenersSpy).toHaveBeenCalled()
  })
})

describe("LocalAdapter", () => {
  let repository: MemoryRepository
  let adapter: LocalAdapter

  beforeEach(() => {
    repository = new MemoryRepository()
    adapter = new LocalAdapter(repository)
    vi.useFakeTimers()
  })

  afterEach(() => {
    adapter.cleanup()
    vi.clearAllMocks()
  })

  it("should initialize with correct relay", () => {
    expect(adapter.urls).toEqual([LOCAL_RELAY_URL])
    expect(adapter.sockets).toEqual([])
  })

  it("should forward received messages", () => {
    const receiveSpy = vi.fn()
    const pubkey = getPubkey(makeSecret())
    const event = prep(makeEvent(1), pubkey)

    adapter.send(["REQ", "r1", {kinds: [1]}])
    adapter.send(["REQ", "r2", {kinds: [2]}])
    adapter.on(AdapterEvent.Receive, receiveSpy)
    repository.publishSync(event)

    expect(receiveSpy).toHaveBeenCalledTimes(1)
    expect(receiveSpy).toHaveBeenCalledWith(["EVENT", "r1", event], LOCAL_RELAY_URL)
  })

  it("should answer a request from the repository, then close it out", async () => {
    const receiveSpy = vi.fn()
    const pubkey = getPubkey(makeSecret())
    const event = prep(makeEvent(1), pubkey)

    repository.publishSync(event)
    adapter.on(AdapterEvent.Receive, receiveSpy)
    adapter.send(["REQ", "r1", {kinds: [1]}])

    await vi.runAllTimersAsync()

    expect(receiveSpy.mock.calls.map(([message]) => message)).toEqual([
      ["EVENT", "r1", event],
      ["EOSE", "r1"],
    ])
  })

  it("should count from the repository", async () => {
    const receiveSpy = vi.fn()
    const pubkey = getPubkey(makeSecret())

    repository.publishSync(prep(makeEvent(1), pubkey))
    adapter.on(AdapterEvent.Receive, receiveSpy)
    adapter.send(["COUNT", "c1", {kinds: [1]}])

    await vi.runAllTimersAsync()

    expect(receiveSpy).toHaveBeenCalledWith(["COUNT", "c1", {count: 1}], LOCAL_RELAY_URL)
  })

  it("should not answer a request closed before the repository did", async () => {
    const receiveSpy = vi.fn()

    repository.publishSync(prep(makeEvent(1), getPubkey(makeSecret())))
    adapter.on(AdapterEvent.Receive, receiveSpy)
    adapter.send(["REQ", "r1", {kinds: [1]}])
    adapter.send(["CLOSE", "r1"])

    await vi.runAllTimersAsync()

    expect(receiveSpy).not.toHaveBeenCalled()
  })

  it("should close a request or count the repository fails to answer", async () => {
    const receiveSpy = vi.fn()

    vi.spyOn(repository, "query").mockRejectedValue(new Error("disk gone"))
    vi.spyOn(repository, "count").mockRejectedValue(new Error("disk gone"))
    adapter.on(AdapterEvent.Receive, receiveSpy)
    adapter.send(["REQ", "r1", {kinds: [1]}])
    adapter.send(["COUNT", "c1", {kinds: [1]}])

    await vi.runAllTimersAsync()

    expect(receiveSpy.mock.calls.map(([message]) => message)).toEqual([
      ["CLOSED", "r1", "error: Error: disk gone"],
      ["CLOSED", "c1", "error: Error: disk gone"],
    ])
  })

  it("should send messages to relay", async () => {
    const publishSpy = vi.spyOn(repository, "publish")
    const pubkey = getPubkey(makeSecret())
    const event = prep(makeEvent(1), pubkey)

    adapter.send(["EVENT", event])

    await vi.runAllTimersAsync()

    expect(publishSpy).toHaveBeenCalledTimes(1)
    expect(publishSpy).toHaveBeenCalledWith(event)
  })
})

describe("getAdapter", () => {
  let pool: Pool
  let repository: MemoryRepository

  beforeEach(() => {
    pool = new Pool()

    repository = new MemoryRepository()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it("should return LocalAdapter for local relay URL", () => {
    const url = LOCAL_RELAY_URL
    const adapter = getAdapter(url, {repository})
    expect(adapter).toBeInstanceOf(LocalAdapter)
  })

  it("should return SocketAdapter for remote relay URL", () => {
    const url = "wss://test.relay"
    const adapter = getAdapter(url, {pool})
    expect(adapter).toBeInstanceOf(SocketAdapter)
  })

  it("should use custom adapter if provided", () => {
    const customAdapter = new SocketAdapter(new Socket("wss://test.relay"))
    const getCustomAdapter = vi.fn().mockReturnValue(customAdapter)
    const url = "wss://test.relay"

    const adapter = getAdapter(url, {getAdapter: getCustomAdapter})

    expect(getCustomAdapter).toHaveBeenCalledWith(
      url,
      expect.objectContaining({getAdapter: getCustomAdapter}),
    )
    expect(adapter).toBe(customAdapter)
  })
})
