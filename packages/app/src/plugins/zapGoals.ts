import {ZAP_RECEIPT} from "@welshman/util"
import type {TrustedEvent} from "@welshman/util"
import {derived, projection} from "@welshman/store"
import type {AsyncProjection, Readable} from "@welshman/store"
import {ZapGoal} from "@welshman/domain"
import type {ZapGoalProgress} from "@welshman/domain"
import {Domain} from "./domain.js"
import {Events} from "./events.js"
import {Zappers} from "./zappers.js"
import type {IApp} from "../app.js"

/** NIP-75 zap goals, whose progress counts valid receipts sent before the goal closed. */
export class ZapGoals {
  constructor(readonly app: IApp) {}

  progress = (event: TrustedEvent, relays: string[] = []): AsyncProjection<ZapGoalProgress> => {
    const goal = this.app.use(Domain).reader(ZapGoal)(event)
    const zappers = this.app.use(Zappers)
    const receipts = this.app.use(Events).all([{kinds: [ZAP_RECEIPT], "#e": [event.id]}])
    const validated = ($receipts: TrustedEvent[]) =>
      zappers.validZapReceipts($receipts, event, relays)

    return {
      ...projection(
        derived<Readable<TrustedEvent[]>, ZapGoalProgress>(
          receipts.$,
          ($receipts, set) => validated($receipts).$.subscribe(zaps => set(goal.progress(zaps))),
          goal.progress([]),
        ),
        () => goal.progress(validated(receipts.get()).get()),
      ),
      load: async () => goal.progress(validated(await receipts.load()).get()),
    }
  }
}
