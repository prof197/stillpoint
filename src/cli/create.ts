import { type Handlers, type Output, UNBUILT } from "./handlers.ts";
import { formatRun, formatWaiting, type OpenReview } from "./review.ts";

export interface HandlerOptions {
  readonly openReview: OpenReview;
  readonly output: Output;
}

/** The handlers the `stillpoint` command runs, over the review API that `openReview` opens. */
export function createHandlers(options: HandlerOptions): Handlers {
  const { openReview, output } = options;
  const print = (lines: readonly string[]) => {
    for (const line of lines) output.out(line);
  };

  return {
    ...UNBUILT,

    async reviewList({ db, population }) {
      const review = await openReview(db);
      print(formatWaiting(await review.waiting(population === undefined ? {} : { population })));
    },

    async reviewShow({ db, runId }) {
      const review = await openReview(db);
      print(formatRun(await review.show(runId)));
    },
  };
}
