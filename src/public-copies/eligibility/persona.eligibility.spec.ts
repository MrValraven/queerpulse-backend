import { PublicCopySurface } from '../entities/public-copy.entity';
import {
  PERSONA_PUBLIC_COPY_CANDIDATES,
  PERSONA_PUBLIC_COPY_SQL,
  personaItemImageTargetRef,
} from './persona.eligibility';

const ITEM_ID = 'f1000000-0000-4000-8000-000000000001';

describe('persona public copy eligibility', () => {
  it('names each item image slot by the item id and the slot', () => {
    expect([
      personaItemImageTargetRef(ITEM_ID, { kind: 'image' }),
      personaItemImageTargetRef(ITEM_ID, { kind: 'cover-up-before' }),
      personaItemImageTargetRef(ITEM_ID, { kind: 'session', index: 2 }),
    ]).toEqual([ITEM_ID, `${ITEM_ID}:before`, `${ITEM_ID}:session-2`]);
  });

  it('covers every persona surface and the Studio preview cover', () => {
    for (const surface of [
      PublicCopySurface.PersonaAvatar,
      PublicCopySurface.PersonaCover,
      PublicCopySurface.PersonaItem,
      PublicCopySurface.PersonaPost,
      PublicCopySurface.StudioPreviewCover,
    ]) {
      expect(PERSONA_PUBLIC_COPY_SQL).toContain(
        `"pc"."surface" = '${surface}'`,
      );
    }
  });

  it('serves a copy only while the live column still holds its source', () => {
    for (const liveColumn of [
      `"sp"."avatar_url" = "pc"."source_key"`,
      `"sp"."cover_url" = "pc"."source_key"`,
      `"persona_post"."image_key" = "pc"."source_key"`,
      `"landing_release"."cover_key" = "pc"."source_key"`,
      `END) = "pc"."source_key"`,
    ]) {
      expect(PERSONA_PUBLIC_COPY_SQL).toContain(liveColumn);
    }
  });

  it('holds a persona page to the signed-out rule', () => {
    for (const condition of [
      `"sp"."status" = 'published'`,
      `"sp"."visibility" = 'open'`,
      `"sp"."link_visibility" = 'unlinked'`,
      `"sp"."removed_at" IS NULL`,
      `"persona_creator"."status" = 'active'`,
      `"persona_moderation"."subject_type" = 'subprofile'`,
    ]) {
      expect(PERSONA_PUBLIC_COPY_SQL).toContain(condition);
    }
  });

  it('takes no bound parameter, so the files route and the prune share it', () => {
    expect(PERSONA_PUBLIC_COPY_SQL).not.toMatch(/\$\d/);
    for (const candidate of PERSONA_PUBLIC_COPY_CANDIDATES) {
      expect(candidate.candidatesSql).not.toMatch(/\$\d/);
    }
  });

  it('lists backfill targets for every persona surface', () => {
    expect(
      [
        ...new Set(
          PERSONA_PUBLIC_COPY_CANDIDATES.map((candidate) => candidate.surface),
        ),
      ].sort(),
    ).toEqual(
      [
        PublicCopySurface.PersonaAvatar,
        PublicCopySurface.PersonaCover,
        PublicCopySurface.PersonaItem,
        PublicCopySurface.PersonaPost,
        PublicCopySurface.StudioPreviewCover,
      ].sort(),
    );
  });
});
