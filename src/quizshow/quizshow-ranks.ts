/**
 * Pulse Live (`quizshow`) ranks (contract 7.1): one `competitionRanks` sort
 * for a whole frame batch, then a rank lookup per entrant. Pure, and emitted
 * to the frontend by `pnpm run contracts:emit`, so the demo engine ranks with
 * this same code. Each engine reads its own entrant totals and hands them in.
 */
import type { QuizshowTeamColorKey } from './quizshow.contract';
import { competitionRanks } from './quizshow-scoring';

/** One ranked entrant: a player, or a team in team mode. */
export interface QuizshowEntrantTotal {
  entrantId: string;
  kind: 'player' | 'team';
  name: string;
  colorKey: QuizshowTeamColorKey | null;
  score: number;
}

/** Every entrant with its competition rank, sorted once, and an id lookup into it (contract 7.1). */
export interface QuizshowRankIndex {
  ranked: ReadonlyArray<QuizshowEntrantTotal & { rank: number }>;
  rankByEntrantId: ReadonlyMap<string, number>;
}

/** The rank index over the entrants' totals: one sort, then a map from id to rank. */
export function rankIndexOf(
  totals: readonly QuizshowEntrantTotal[],
): QuizshowRankIndex {
  const ranked = competitionRanks(totals);
  const rankByEntrantId = new Map<string, number>();
  for (const entry of ranked) rankByEntrantId.set(entry.entrantId, entry.rank);
  return { ranked, rankByEntrantId };
}

/** The entrant's rank; an unknown or null id ranks after every entrant. */
export function rankOf(
  index: QuizshowRankIndex,
  entrantId: string | null,
): number {
  const lastRank = index.ranked.length + 1;
  if (entrantId === null) return lastRank;
  return index.rankByEntrantId.get(entrantId) ?? lastRank;
}
