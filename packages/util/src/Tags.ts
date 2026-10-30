import {ensurePlural, isHex32, removeUndefined, toInt} from "@welshman/lib"
import {isRelayUrl, normalizeRelayUrl} from "./Relay.js"
import {Address} from "./Address.js"
import {isKind, normalizeKind} from "./Kinds.js"
import {isMsats} from "./Lightning.js"
import {normalizeTopic} from "./Topics.js"

export type TagSpec<T = string> = {
  keys: string[]
  matchValue?: (value: string) => boolean
  normalizeValue?: (value: string) => T
}

// prettier-ignore
export const tagSpec = <T=string>(
  keys: string | string[],
  matchValue?: (value: string) => boolean,
  normalizeValue?: (value: string) => T,
): TagSpec<T> => ({keys: ensurePlural(keys), matchValue, normalizeValue})

export const hexTags = (keys: string | string[]) => tagSpec(keys, isHex32)

export const kindTags = (keys: string | string[]) => tagSpec(keys, isKind, normalizeKind)

export const msatsTags = (keys: string | string[]) => tagSpec(keys, isMsats, toInt)

export const topicTags = (keys: string | string[]) => tagSpec(keys, undefined, normalizeTopic)

export const timestampTags = (keys: string | string[]) =>
  tagSpec(keys, value => /^\d+$/.test(value), toInt)

export const addressTags = (keys: string | string[]) =>
  tagSpec(keys, value => Address.isAddress(value))

export const relayTags = (keys: string | string[]) => tagSpec(keys, isRelayUrl, normalizeRelayUrl)

// Only the slot after the value, since a petname or an address can parse as a relay url too.
export const getRelayHints = (tag: string[]) => (isRelayUrl(tag[2] ?? "") ? [tag[2]] : [])

const URL_PROTOCOLS = ["http:", "https:", "ws:", "wss:"]

// Other schemes (`javascript:`, `data:`, `file:`) are unsafe to render as links, so they don't match.
const isUrl = (value: string) => {
  try {
    return URL_PROTOCOLS.includes(new URL(value).protocol)
  } catch (e) {
    return false
  }
}

// Any absolute http(s) or ws(s) url, where `relayTags` accepts only websocket relays.
export const urlTags = (keys: string | string[]) => tagSpec(keys, isUrl)

export const tagMatcher = (spec: TagSpec<any>) => (tag: string[]) => {
  if (!spec.keys.includes(tag[0])) return false
  if (spec.matchValue && (!tag[1] || !spec.matchValue(tag[1]))) return false

  return true
}

export const matchTags = <T>(spec: TagSpec<T>, tags: string[][]) => tags.filter(tagMatcher(spec))

export const matchTag = <T>(spec: TagSpec<T>, tags: string[][]) => tags.find(tagMatcher(spec))

export const tagValueExtractor =
  <T>(spec: TagSpec<T>) =>
  (tag: string[]): T =>
    (spec.normalizeValue ? spec.normalizeValue(tag[1]) : tag[1]) as T

// Matches a tag by its normalized value rather than its raw one, so a tag written
// by another client in a different form still matches.
export const tagValueMatcher =
  <T>(spec: TagSpec<T>, value: T) =>
  (tag: string[]) =>
    tagMatcher(spec)(tag) && tagValueExtractor(spec)(tag) === value

export const tagValues = <T>(spec: TagSpec<T>, tags: string[][]): NonNullable<T>[] =>
  removeUndefined(matchTags(spec, tags).map(tagValueExtractor(spec)))

export const tagValue = <T>(spec: TagSpec<T>, tags: string[][]): T | undefined => {
  const tag = matchTag(spec, tags)

  return tag ? tagValueExtractor(spec)(tag) : undefined
}

/** An event's NIP-40 `expiration` timestamp, or undefined if it has none that parses. */
export const getExpiration = (event: {tags: string[][]}) =>
  tagValue(timestampTags("expiration"), event.tags)
