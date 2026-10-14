import {describe, it, expect} from "vitest"
import {
  tagSpec,
  hexTags,
  kindTags,
  msatsTags,
  topicTags,
  addressTags,
  getRelayHints,
  relayTags,
  urlTags,
  matchTag,
  matchTags,
  tagValue,
  tagValueMatcher,
  tagValues,
} from "../src/Tags"

const pubkey = "ee".repeat(32)
const eventId = "ff".repeat(32)
const address = `30023:${pubkey}:test`

describe("Tags", () => {
  const tags = [
    ["p", pubkey],
    ["e", eventId],
    ["t", "test"],
  ]

  describe("selection", () => {
    it("matchTags/matchTag select by key", () => {
      expect(matchTags(tagSpec("p"), tags)).toEqual([["p", pubkey]])
      expect(matchTags(tagSpec(["p", "e"]), tags)).toHaveLength(2)
      expect(matchTag(tagSpec("p"), tags)).toEqual(["p", pubkey])
      expect(matchTag(tagSpec("x"), tags)).toBeUndefined()
    })

    it("tagValues/tagValue read t[1]", () => {
      expect(tagValues(tagSpec("p"), tags)).toEqual([pubkey])
      expect(tagValue(tagSpec("p"), tags)).toBe(pubkey)
      expect(tagValue(tagSpec("x"), tags)).toBeUndefined()
    })

    it("tagValueMatcher matches a value however it was spelled", () => {
      const t = [
        ["r", "wss://relay.example.com"],
        ["r", "wss://other.example.com/"],
        ["other", "wss://relay.example.com/"],
      ]

      expect(t.filter(tagValueMatcher(relayTags("r"), "wss://relay.example.com/"))).toEqual([
        ["r", "wss://relay.example.com"],
      ])
    })
  })

  describe("value-typed specs", () => {
    it("hexTags matches 32-byte hex values", () => {
      const t = [
        ["e", eventId],
        ["e", "invalid"],
        ["other", eventId],
      ]

      expect(matchTags(hexTags("e"), t)).toEqual([["e", eventId]])
      expect(tagValues(hexTags("e"), t)).toEqual([eventId])
    })

    it("addressTags matches replaceable addresses", () => {
      const t = [
        ["a", address],
        ["a", "invalid"],
        ["other", address],
      ]

      expect(tagValues(addressTags("a"), t)).toEqual([address])
    })

    it("topicTags strips a leading #", () => {
      const t = [
        ["t", "topic1"],
        ["t", "#topic2"],
        ["other", "topic3"],
      ]

      expect(matchTags(topicTags("t"), t)).toHaveLength(2)
      expect(tagValues(topicTags("t"), t)).toEqual(["topic1", "topic2"])
    })

    it("relayTags matches relay urls across r/relay keys and normalizes them", () => {
      const t = [
        ["r", "wss://relay.example.com"],
        ["relay", "wss://Relay2.Example.com/"],
        ["r", "invalid"],
        ["other", "wss://relay.example.com"],
      ]

      expect(tagValues(relayTags(["r", "relay"]), t)).toEqual([
        "wss://relay.example.com/",
        "wss://relay2.example.com/",
      ])
    })

    it("urlTags matches absolute http(s)/ws(s) urls without normalizing them", () => {
      const t = [
        ["r", "https://example.com/Page"],
        ["r", "wss://relay.example.com"],
        ["r", "example.com"],
        ["r", "javascript:alert(1)"],
        ["r", "data:text/html,<script>alert(1)</script>"],
        ["r", "file:///etc/passwd"],
        ["other", "https://example.com/"],
      ]

      expect(tagValues(urlTags("r"), t)).toEqual([
        "https://example.com/Page",
        "wss://relay.example.com",
      ])
    })

    it("kindTags matches numeric kinds and reads them as numbers", () => {
      const t = [
        ["k", "1"],
        ["k", "invalid"],
        ["other", "1"],
      ]

      expect(matchTags(kindTags("k"), t)).toHaveLength(1)
      expect(tagValues(kindTags("k"), t)).toEqual([1])
    })

    it("msatsTags matches whole millisats and reads them as numbers", () => {
      const t = [
        ["amount", "21000"],
        ["amount", "21000.9"],
        ["amount", "21000abc"],
        ["amount", "-1"],
        ["other", "21000"],
      ]

      expect(matchTags(msatsTags("amount"), t)).toHaveLength(1)
      expect(tagValues(msatsTags("amount"), t)).toEqual([21000])
      expect(tagValue(msatsTags("amount"), [["amount", "21000.9"]])).toBeUndefined()
    })
  })

  describe("getRelayHints", () => {
    it("reads the relay url after a tag's value, and nothing else", () => {
      expect(getRelayHints(["e", eventId, "wss://relay.example.com/"])).toEqual([
        "wss://relay.example.com/",
      ])
      expect(getRelayHints(["e", eventId, "junk"])).toEqual([])
      expect(getRelayHints(["e", eventId])).toEqual([])
      expect(getRelayHints(["p", pubkey, "", "jack.dev"])).toEqual([])
      expect(getRelayHints(["a", `30023:${pubkey}:me@relay.example.com`])).toEqual([])
    })
  })
})
