import type { DataSource } from 'typeorm';
import type { ModAuditService } from '../moderation/mod-audit.service';
import {
  ADMIN_TITLE_CREDITS_SQL,
  AdminCinemaTitleReader,
} from './admin-cinema-title-reader.service';
import { linkableCinemaPersonaSql } from './cinema-visibility';
import { CinemaCaptionTrack } from './entities/cinema-caption-track.entity';
import { CinemaContentNote } from './entities/cinema-content-note.entity';
import {
  CinemaTitle,
  TitleKind,
  TitleStatus,
} from './entities/cinema-title.entity';

const CREATED_AT = new Date('2026-11-01T10:00:00.000Z');
const UPDATED_AT = new Date('2026-11-02T10:00:00.000Z');

function makeTitle(overrides: Partial<CinemaTitle> = {}): CinemaTitle {
  return {
    id: 'title-1',
    slug: 'night-swim',
    kind: TitleKind.Short,
    title: 'Night Swim',
    format: 'narrative',
    status: TitleStatus.Ready,
    coverImageUrl: null,
    durationSeconds: 840,
    publishedAt: CREATED_AT,
    removedAt: null,
    removedReasonCode: null,
    removedNote: null,
    removedById: null,
    viewCount: 3,
    description: 'Two friends and a lake.',
    directorStatement: null,
    year: 2025,
    countries: ['PT'],
    spokenLanguages: ['pt'],
    moods: ['tender'],
    hasPhotosensitivityWarning: false,
    errorMessage: null,
    pendingMuxUploadId: null,
    pendingMuxAssetId: null,
    sourceSubmissionId: null,
    createdAt: CREATED_AT,
    updatedAt: UPDATED_AT,
    firstPublishedAt: null,
    ...overrides,
  } as CinemaTitle;
}

const CREDIT_ROW = {
  credit_id: 'credit-1',
  credit_role: 'director',
  credit_display_name: 'Ana',
  credit_position: 0,
  credit_identity_tags: ['trans-woman'],
  id: 'persona-1',
  handle: 'ana',
  display_name: 'Ana Souza',
  kind: 'filmmaker',
  avatar_url: null,
  is_persona_linkable: true,
};

describe('AdminCinemaTitleReader', () => {
  let manager: { findOne: jest.Mock; find: jest.Mock; query: jest.Mock };
  let modAudit: { nameForUserId: jest.Mock };
  let reader: AdminCinemaTitleReader;

  beforeEach(() => {
    manager = {
      findOne: jest.fn().mockResolvedValue(makeTitle()),
      find: jest.fn().mockImplementation((entity: unknown) => {
        if (entity === CinemaContentNote) {
          return Promise.resolve([
            {
              id: 'note-1',
              titleId: 'title-1',
              topic: 'Strobing',
              detail: null,
              startSeconds: null,
              endSeconds: null,
              position: 0,
              createdAt: CREATED_AT,
            },
          ]);
        }
        if (entity === CinemaCaptionTrack) {
          return Promise.resolve([
            {
              id: 'track-1',
              titleId: 'title-1',
              language: 'pt',
              label: 'Portuguese',
              isClosedCaptions: false,
              status: 'ready',
              errorMessage: null,
              updatedAt: UPDATED_AT,
            },
          ]);
        }
        return Promise.resolve([]);
      }),
      query: jest.fn().mockResolvedValue([CREDIT_ROW]),
    };
    modAudit = { nameForUserId: jest.fn().mockResolvedValue('Rui Staff') };
    reader = new AdminCinemaTitleReader(
      { manager } as unknown as DataSource,
      modAudit as unknown as ModAuditService,
    );
  });

  it('reads the full editor shape with identity tags read-only and linkability per credit', async () => {
    const title = await reader.getTitle('title-1');
    expect(title.credits[0]).toEqual({
      id: 'credit-1',
      role: 'director',
      displayName: 'Ana',
      persona: expect.objectContaining({ handle: 'ana', name: 'Ana Souza' }),
      isPersonaLinkable: true,
      position: 0,
      identityTags: ['trans-woman'],
    });
    expect(title.hasPendingReplacement).toBe(false);
    expect(title.removedBy).toBeNull();
    expect(title.contentNotes).toEqual([
      expect.objectContaining({ id: 'note-1', topic: 'Strobing', position: 0 }),
    ]);
    expect(title.captionTracks).toEqual([
      {
        id: 'track-1',
        language: 'pt',
        label: 'Portuguese',
        isClosedCaptions: false,
        status: 'ready',
        errorMessage: null,
        updatedAt: UPDATED_AT.toISOString(),
      },
    ]);
    expect(title.publishedAt).toBe(CREATED_AT.toISOString());
  });

  it('reads the credits under the linkable rule in position order', async () => {
    await reader.getTitle('title-1');
    expect(manager.query).toHaveBeenCalledWith(ADMIN_TITLE_CREDITS_SQL, [
      'title-1',
    ]);
    expect(ADMIN_TITLE_CREDITS_SQL).toContain(
      linkableCinemaPersonaSql('persona'),
    );
    expect(ADMIN_TITLE_CREDITS_SQL).toContain(
      'ORDER BY "credit"."position" ASC',
    );
  });

  it('shows a persona that fails the listenable rule with isPersonaLinkable false and keeps the ref', async () => {
    manager.query.mockResolvedValue([
      { ...CREDIT_ROW, is_persona_linkable: false },
    ]);
    const title = await reader.getTitle('title-1');
    const [credit] = title.credits;
    expect(credit?.isPersonaLinkable).toBe(false);
    expect(credit?.persona).toEqual(
      expect.objectContaining({ id: 'persona-1' }),
    );
  });

  it('shows an unlinked credit with no persona', async () => {
    manager.query.mockResolvedValue([
      {
        ...CREDIT_ROW,
        id: null,
        handle: null,
        display_name: null,
        kind: null,
        is_persona_linkable: false,
      },
    ]);
    const title = await reader.getTitle('title-1');
    const [credit] = title.credits;
    expect(credit?.persona).toBeNull();
    expect(credit?.isPersonaLinkable).toBe(false);
  });

  it('flags a pending replacement from either pending column', async () => {
    manager.findOne.mockResolvedValue(
      makeTitle({ pendingMuxUploadId: 'upload-2' }),
    );
    await expect(reader.getTitle('title-1')).resolves.toMatchObject({
      hasPendingReplacement: true,
    });
    manager.findOne.mockResolvedValue(
      makeTitle({ pendingMuxAssetId: 'asset-2' }),
    );
    await expect(reader.getTitle('title-1')).resolves.toMatchObject({
      hasPendingReplacement: true,
    });
  });

  it('names who took the film down', async () => {
    manager.findOne.mockResolvedValue(
      makeTitle({
        removedAt: UPDATED_AT,
        removedReasonCode: 'rights_claim',
        removedNote: 'Label email',
        removedById: 'staff-1',
      }),
    );
    const title = await reader.getTitle('title-1');
    expect(modAudit.nameForUserId).toHaveBeenCalledWith('staff-1');
    expect(title.removedBy).toEqual({
      id: 'staff-1',
      displayName: 'Rui Staff',
    });
    expect(title.removedReasonCode).toBe('rights_claim');
    expect(title.removedNote).toBe('Label email');
  });

  it('reads through the manager it is handed', async () => {
    const transactionManager = {
      findOne: jest.fn().mockResolvedValue(makeTitle()),
      find: jest.fn().mockResolvedValue([]),
      query: jest.fn().mockResolvedValue([]),
    };
    await reader.getTitle('title-1', transactionManager as never);
    expect(transactionManager.findOne).toHaveBeenCalled();
    expect(manager.findOne).not.toHaveBeenCalled();
  });

  it('answers 404 cinema_title_not_found', async () => {
    manager.findOne.mockResolvedValue(null);
    await expect(reader.getTitle('missing')).rejects.toMatchObject({
      response: { code: 'cinema_title_not_found', statusCode: 404 },
    });
  });

  it('locks the title row for update and answers 404 when it is missing', async () => {
    await reader.loadTitleForUpdate(manager as never, 'title-1');
    expect(manager.findOne).toHaveBeenCalledWith(CinemaTitle, {
      where: { id: 'title-1' },
      lock: { mode: 'pessimistic_write' },
    });
    manager.findOne.mockResolvedValue(null);
    await expect(
      reader.loadTitleForUpdate(manager as never, 'missing'),
    ).rejects.toMatchObject({
      response: { code: 'cinema_title_not_found', statusCode: 404 },
    });
  });
});
