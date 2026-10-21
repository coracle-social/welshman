import {afterEach, beforeEach, describe, expect, it, vi} from "vitest"
import {makeSecret} from "@welshman/util"
import {Nip01Signer} from "../src/signers/nip01"
import {Nip46Broker, Nip46Event, Nip46Receiver} from "../src/signers/nip46"

const {request} = vi.hoisted(() => ({request: vi.fn()}))

vi.mock("@welshman/net", async importOriginal => ({
  ...(await importOriginal<typeof import("@welshman/net")>()),
  request,
}))

const makeReceiver = () =>
  new Nip46Receiver(Nip01Signer.ephemeral(), {
    relays: ["wss://relay.test/"],
    clientSecret: makeSecret(),
  })

const closeSubscription = () => request.mock.calls.at(-1)![0].onClose()

describe("Nip46Receiver", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    request.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("listens again when its subscription closes", async () => {
    const receiver = makeReceiver()

    await receiver.start()

    expect(request).toHaveBeenCalledTimes(1)

    closeSubscription()

    await vi.advanceTimersByTimeAsync(1000)

    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls[1][0].filters).toEqual(request.mock.calls[0][0].filters)
  })

  it("waits longer each time the subscription closes right away", async () => {
    const receiver = makeReceiver()

    await receiver.start()
    closeSubscription()
    await vi.advanceTimersByTimeAsync(1000)
    closeSubscription()
    await vi.advanceTimersByTimeAsync(1000)

    expect(request).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(1000)

    expect(request).toHaveBeenCalledTimes(3)
  })

  it("starts over after a subscription that lasted", async () => {
    const receiver = makeReceiver()

    await receiver.start()
    closeSubscription()
    await vi.advanceTimersByTimeAsync(1000)
    await vi.advanceTimersByTimeAsync(60_000)
    closeSubscription()
    await vi.advanceTimersByTimeAsync(1000)

    expect(request).toHaveBeenCalledTimes(3)
  })

  it("stays closed once stopped", async () => {
    const receiver = makeReceiver()

    await receiver.start()
    receiver.stop()
    closeSubscription()

    await vi.advanceTimersByTimeAsync(60_000)

    expect(request).toHaveBeenCalledTimes(1)
  })
})

describe("Nip46Broker", () => {
  const makeBroker = () =>
    new Nip46Broker({
      relays: ["wss://relay.test/"],
      clientSecret: makeSecret(),
      signerPubkey: "ee".repeat(32),
    })

  it("connects when the signer doesn't support switch_relays", async () => {
    const broker = makeBroker()

    vi.spyOn(broker, "send").mockImplementation(async method => {
      if (method === "switch_relays") {
        throw new Error("unsupported method: switch_relays")
      }

      return "ack"
    })

    await expect(broker.connect()).resolves.toBe("ack")
    expect(broker.params.relays).toEqual(["wss://relay.test/"])
  })

  it("moves to the relays the signer switches to", async () => {
    const broker = makeBroker()

    vi.spyOn(broker, "send").mockImplementation(async method =>
      method === "switch_relays" ? JSON.stringify(["wss://other.test"]) : "ack",
    )

    await broker.connect()

    expect(broker.params.relays).toEqual(["wss://other.test/"])
  })

  describe("waitForNostrconnect", () => {
    const signerPubkey = "ff".repeat(32)

    const respond = (broker: Nip46Broker, result: string) =>
      broker.receiver.emit(Nip46Event.Receive, {
        id: "1",
        url: "wss://relay.test/",
        event: {pubkey: signerPubkey},
        result,
      })

    it("accepts a signer that echoes the secret", async () => {
      const broker = makeBroker()
      const url = await broker.makeNostrconnectUrl()
      const secret = new URL(url).searchParams.get("secret")!

      vi.spyOn(broker, "send").mockRejectedValue(new Error("unsupported method: switch_relays"))

      const result = broker.waitForNostrconnect(url, new AbortController().signal)

      respond(broker, secret)

      await expect(result).resolves.toMatchObject({result: secret})
      expect(broker.params.signerPubkey).toBe(signerPubkey)
    })

    it("rejects a signer that answers with ack", async () => {
      const broker = makeBroker()
      const url = await broker.makeNostrconnectUrl()
      const result = broker.waitForNostrconnect(url, new AbortController().signal)

      respond(broker, "ack")

      await expect(result).rejects.toMatchObject({result: "ack"})
      expect(broker.params.signerPubkey).toBe("ee".repeat(32))
    })
  })
})
