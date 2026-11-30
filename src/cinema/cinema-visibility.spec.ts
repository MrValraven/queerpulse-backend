import { listenablePersonaSql } from '../studio/studio-visibility';
import {
  isCinemaTitleVisible,
  linkableCinemaPersonaSql,
  visibleCinemaTitleSql,
} from './cinema-visibility';

describe('cinema visibility', () => {
  it('spells the visibility rule once', () => {
    expect(visibleCinemaTitleSql('title')).toBe(
      `("title"."status" = 'ready' AND "title"."published_at" IS NOT NULL AND "title"."removed_at" IS NULL)`,
    );
  });

  it('reads a loaded title the same way', () => {
    expect(
      isCinemaTitleVisible({
        status: 'ready',
        publishedAt: new Date(),
        removedAt: null,
      }),
    ).toBe(true);
    expect(
      isCinemaTitleVisible({
        status: 'ready',
        publishedAt: new Date(),
        removedAt: new Date(),
      }),
    ).toBe(false);
    expect(
      isCinemaTitleVisible({
        status: 'processing',
        publishedAt: new Date(),
        removedAt: null,
      }),
    ).toBe(false);
    expect(
      isCinemaTitleVisible({
        status: 'ready',
        publishedAt: null,
        removedAt: null,
      }),
    ).toBe(false);
  });

  it('links personas through the Studio listenable rule', () => {
    expect(linkableCinemaPersonaSql('persona')).toBe(
      listenablePersonaSql('persona'),
    );
  });
});
