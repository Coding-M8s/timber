import type { Decisions } from "./decisions";
import { orphaned } from "./render";
import type { Review } from "./schema";
import type { ReviewState, Round } from "./service";

interface ReviewView {
  /** The round shown; null when none is published. */
  round: number | null;
  rounds: number[];
  /** Null when no round is published or the shown one cannot be read. */
  review: Review | null;
  /** File names under rounds/<round>/shots/. */
  shots: string[];
  /** Why the shown round cannot be read; null when it can. */
  problem: string | null;
}

export type DecisionsView = Decisions & {
  /** Slugs decided here that the latest round no longer has. */
  orphaned: string[];
};

export function reviewView(state: ReviewState, round: Round | null): ReviewView {
  return {
    round: round?.number ?? null, rounds: state.rounds.map(value => value.number),
    review: round?.review ?? null, shots: round?.shots ?? [], problem: round?.problem ?? null,
  };
}

export function decisionsView(state: ReviewState): DecisionsView[] {
  const latest = state.rounds.at(-1)?.review ?? null;
  return state.decisions.map(entry => ({ ...entry, orphaned: orphaned(entry, latest) }));
}
