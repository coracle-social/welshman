# Tags

The Tags module selects tags and reads their values out of a Nostr event's `tags` array. A selector takes a `TagSpec`, which names the tags to match, followed by the `tags` array.

## TagSpec

A `TagSpec` describes which tags to match and how to read their value:

```typescript
type TagSpec<T = string> = {
  keys: string[]                          // tag names to match (tag[0])
  matchValue?: (value: string) => boolean // optional filter on tag[1]
  normalizeValue?: (value: string) => T   // optional transform of tag[1]
}

// Build a spec. `keys` accepts a single string or an array.
tagSpec(keys: string | string[], matchValue?, normalizeValue?): TagSpec
```

### Typed spec builders

Shortcuts for the common value types. Each pins `keys` and an appropriate `matchValue`/`normalizeValue`:

```typescript
hexTags(keys)      // matchValue = isHex32           — 32-byte hex (e/p tags, ids, pubkeys)
addressTags(keys)  // matchValue = Address.isAddress — replaceable addresses (a tags)
relayTags(keys)    // matchValue = isRelayUrl        — relay urls (r/relay tags)
urlTags(keys)      // matches any absolute http(s)/ws(s) url, unnormalized (e.g. NIP-32 r tags)
topicTags(keys)    // normalizeValue strips a leading "#" (t tags)
kindTags(keys)     // values are parsed to `number` (k tags)
msatsTags(keys)    // matchValue = isMsats          — whole millisats, parsed to `number` (amount tags)
```

## Selecting and reading

```typescript
// All tags matching the spec
matchTags(spec, tags): string[][]

// First tag matching the spec, or undefined
matchTag(spec, tags): string[] | undefined

// Values (tag[1], normalized) of all matching tags; undefined values are dropped
tagValues(spec, tags): T[]

// Value (tag[1], normalized) of the first matching tag, or undefined
tagValue(spec, tags): T | undefined
```

`tagMatcher(spec)` and `tagValueExtractor(spec)` return the underlying `(tag) => boolean` predicate and `(tag) => T` reader.

`tagValueMatcher(spec, value)` narrows that predicate to one value, compared after normalization, so a relay tagged `wss://nos.lol` matches `wss://nos.lol/`.

`getRelayHints(tag)` reads the relay hint a tag naming an event, address or person carries after its value. It returns `[url]` when the hint is a relay url and `[]` otherwise, since hints are optional and often junk.

## Example

```typescript
import {tagSpec, hexTags, topicTags, relayTags, matchTags, tagValue, tagValues} from "@welshman/util"

// Values of specific tag types
const pubkeys = tagValues(hexTags("p"), event.tags)     // string[]
const topics = tagValues(topicTags("t"), event.tags)    // "#nostr" -> "nostr"
const relays = tagValues(relayTags(["r", "relay"]), event.tags)

// Match multiple keys at once
const refs = matchTags(tagSpec(["p", "e"]), event.tags)

// Single value
const title = tagValue(tagSpec("title"), event.tags)    // string | undefined
```

## See also

Threading is kind-specific and lives on the readers in [`@welshman/domain`](../domain/content): `NoteReader` (NIP-10, kind 1) and `CommentReader` (NIP-22, kind 1111) each read a reply's `root()` and `parent()` as an `EventRef`.
