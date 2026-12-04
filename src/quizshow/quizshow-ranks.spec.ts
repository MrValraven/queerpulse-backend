import {
  rankIndexOf,
  rankOf,
  type QuizshowEntrantTotal,
} from './quizshow-ranks';

function playerTotal(
  entrantId: string,
  name: string,
  score: number,
): QuizshowEntrantTotal {
  return { entrantId, kind: 'player', name, colorKey: null, score };
}

describe('rankIndexOf', () => {
  it('gives tied scores one competition rank and skips the next place', () => {
    const index = rankIndexOf([
      playerTotal('player-bea', 'Bea', 0),
      playerTotal('player-rita', 'Rita', 1100),
      playerTotal('player-nuno', 'Nuno', 1100),
    ]);

    expect(index.ranked.map((entry) => [entry.entrantId, entry.rank])).toEqual([
      ['player-nuno', 1],
      ['player-rita', 1],
      ['player-bea', 3],
    ]);
    expect(index.rankByEntrantId.get('player-bea')).toBe(3);
  });

  it('orders equal scores by name ignoring case and accents, then by id', () => {
    const index = rankIndexOf([
      playerTotal('player-b', 'ana', 500),
      playerTotal('player-a', 'Ána', 500),
      playerTotal('player-c', 'Zé', 500),
    ]);

    expect(index.ranked.map((entry) => entry.entrantId)).toEqual([
      'player-a',
      'player-b',
      'player-c',
    ]);
    expect(index.ranked.every((entry) => entry.rank === 1)).toBe(true);
  });

  it('answers an empty index for no entrants', () => {
    const index = rankIndexOf([]);

    expect(index.ranked).toEqual([]);
    expect(index.rankByEntrantId.size).toBe(0);
  });
});

describe('rankOf', () => {
  const index = rankIndexOf([
    playerTotal('player-rita', 'Rita', 900),
    playerTotal('player-nuno', 'Nuno', 300),
  ]);

  it('reads a known entrant from the index', () => {
    expect(rankOf(index, 'player-nuno')).toBe(2);
  });

  it('ranks an unknown or null id after every entrant', () => {
    expect(rankOf(index, 'player-gone')).toBe(3);
    expect(rankOf(index, null)).toBe(3);
  });
});
