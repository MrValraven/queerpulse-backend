import type { QuizEventGameWinnerCandidate } from './quizshow-game-finished.events';
import { isActivePlayer } from './quizshow-engine-state';
import type { QuizshowLiveState } from './quizshow-engine-types';
import type { QuizshowStoredPodiumEntry } from './entities/quizshow-result.entity';

/** The players a finished event session needs to count as an event game on its own. */
export const QUIZSHOW_COUNTED_GAME_MIN_PLAYERS = 2;

/**
 * The members who took part in the session as the host remote lists them:
 * active players (neither removed nor gone), co-host players left out, one
 * per member.
 */
export function countedPlayerCountOf(
  state: Pick<QuizshowLiveState, 'players'>,
): number {
  const countedUserIds = new Set<string>();
  for (const player of state.players.values()) {
    if (isActivePlayer(player) && !player.isCohostPlayer) {
      countedUserIds.add(player.userId);
    }
  }
  return countedUserIds.size;
}

/**
 * True when a finished session takes the next event game number (contract 5.1):
 * an event session that is a real game and has some entrant in first place,
 * played by at least two members or counted on purpose by the host
 * (`shouldCountGame`, the remote's "Count this game"). A host's trial run on
 * their own keeps the event's game numbers and their badges free.
 */
export function shouldNumberEventGame(
  state: Pick<QuizshowLiveState, 'kind' | 'isPractice' | 'players'>,
  podium: readonly QuizshowStoredPodiumEntry[],
  shouldCountGame = false,
): boolean {
  return (
    state.kind === 'event' &&
    !state.isPractice &&
    podium.some((entry) => entry.place === 1) &&
    (shouldCountGame ||
      countedPlayerCountOf(state) >= QUIZSHOW_COUNTED_GAME_MIN_PLAYERS)
  );
}

/**
 * Members who won the game (contract 5.2): every first place entry, a solo
 * entry yields its player and a team entry yields its active members. Co-host
 * players never win. Deduplicated by user id, in podium order then joined order.
 */
export function eventGameWinnersOf(
  state: Pick<QuizshowLiveState, 'players' | 'teams'>,
  podium: readonly QuizshowStoredPodiumEntry[],
): QuizEventGameWinnerCandidate[] {
  const winnersByUserId = new Map<string, QuizEventGameWinnerCandidate>();
  const addWinner = (candidate: QuizEventGameWinnerCandidate): void => {
    if (!winnersByUserId.has(candidate.userId)) {
      winnersByUserId.set(candidate.userId, candidate);
    }
  };

  for (const entry of podium) {
    if (entry.place !== 1) continue;

    if (entry.kind === 'player') {
      const player = state.players.get(entry.entrantId);
      if (!player || player.isCohostPlayer) continue;
      addWinner({
        userId: player.userId,
        screenName: player.screenName,
        teamName: null,
      });
      continue;
    }

    const teamName = state.teams.get(entry.entrantId)?.name ?? null;
    const members = [...state.players.values()]
      .filter(
        (player) =>
          player.teamId === entry.entrantId &&
          isActivePlayer(player) &&
          !player.isCohostPlayer,
      )
      .sort((first, second) => first.joinedAt - second.joinedAt);
    for (const member of members) {
      addWinner({
        userId: member.userId,
        screenName: member.screenName,
        teamName,
      });
    }
  }

  return [...winnersByUserId.values()];
}
