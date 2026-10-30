import {on, add, call, throttle} from "@welshman/lib"
import type {Maybe} from "@welshman/lib"
import {normalizeTopic} from "@welshman/util"
import {readable, derived, deriveItems, projection} from "@welshman/store"
import type {Readable, RepositoryUpdate, Projection} from "@welshman/store"
import {createSearch} from "./base.js"
import type {Search} from "./base.js"
import type {IApp} from "../app.js"

export type Topic = {
  name: string
  count: number
}

const onCountError = (error: unknown) => console.error("Failed to count topics", error)

// Tag values that normalize to the same topic count together
const toTopicsByName = (counts: Map<string, number>) => {
  const topicsByName = new Map<string, Topic>()

  for (const [value, count] of counts) {
    const name = normalizeTopic(value).toLowerCase()

    topicsByName.set(name, {name, count: add(topicsByName.get(name)?.count, count)})
  }

  return topicsByName
}

/** Hashtag topics, each counted by the stored events that carry it. */
export class Topics {
  byName: Projection<Map<string, Topic>>
  all: Projection<Topic[]>
  topicSearch: Readable<Search<string, Topic>>

  constructor(readonly app: IApp) {
    let topicsByName = new Map<string, Topic>()

    this.byName = projection(
      readable(topicsByName, set => {
        let stopped = false
        let current: Maybe<AbortController>

        // A recount supersedes any still in flight, whose answer would be older
        const recount = throttle(1000, () => {
          if (!stopped) {
            current?.abort()
            current = new AbortController()

            const {signal} = current

            app.repository.countTags("t", {signal}).then(
              counts => {
                topicsByName = toTopicsByName(counts)
                set(topicsByName)
              },
              error => {
                if (!signal.aborted) onCountError(error)
              },
            )
          }
        })

        const unsubscribers = [
          // Removals carry only ids, so any of them might have been tagged
          on(app.repository, "update", ({added, removed}: RepositoryUpdate) => {
            if (removed.size > 0 || added.some(event => event.tags.some(tag => tag[0] === "t"))) {
              recount()
            }
          }),
          on(app.repository, "clear", recount),
        ]

        recount()

        return () => {
          stopped = true
          current?.abort()
          unsubscribers.forEach(call)
        }
      }),
      () => topicsByName,
    )

    this.all = projection(deriveItems(this.byName.$))

    this.topicSearch = derived(this.all.$, $topics =>
      createSearch($topics, {
        getValue: (topic: Topic) => topic.name,
        fuseOptions: {keys: ["name"]},
      }),
    )
  }
}
