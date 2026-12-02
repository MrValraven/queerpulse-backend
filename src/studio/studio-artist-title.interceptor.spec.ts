import { CallHandler, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of } from 'rxjs';
import { DataSource } from 'typeorm';
import { Public } from '../auth/decorators/public.decorator';
import { STUDIO_ARTIST_OWNER_NAMES_SQL } from './studio-artist-title';
import { StudioArtistTitleInterceptor } from './studio-artist-title.interceptor';

const LINKED_POET_ID = '0b6f2d0e-6a51-4c1f-9a4e-2f3d1c5b7a01';
const UNLINKED_POET_ID = '1c7e3f1f-7b62-4d2a-8b5f-3a4e2d6c8b02';
const CHOSEN_NAME_ID = '2d8f4a2a-8c73-4e3b-9c6a-4b5f3e7d9c03';
const LINKED_MUSICIAN_ID = '3e9a5b3b-9d84-4f4c-ad7b-5c6a4f8eac04';

function artistRef(id: string, name: string, kind: string) {
  return {
    id,
    handle: `handle-${id.slice(0, 4)}`,
    name,
    kind,
    avatarUrl: null,
  };
}

function linkedOwnerRow(personaId: string, handle: string, ownerName: string) {
  return {
    persona_id: personaId,
    persona_handle: handle,
    is_published: true,
    owner_name: ownerName,
  };
}

function buildInterceptor(rows: unknown[]) {
  const query = jest.fn().mockResolvedValue(rows);
  const interceptor = new StudioArtistTitleInterceptor(
    { query } as unknown as DataSource,
    new Reflector(),
  );
  return { interceptor, query };
}

/** A member-only route: no `@Public()` on the handler or the class. */
class MemberOnlyController {}
function memberOnlyHandler(): void {}

/** Shaped like `StudioLandingController`: `@Public()` on the handler. */
class PublicLandingController {}
function publicLandingHandler(): void {}
Public()(publicLandingHandler);

/** `@Public()` on the class covers every handler. */
@Public()
class PublicClassController {}
function publicClassHandler(): void {}

function httpContextFor(
  controllerClass: abstract new () => unknown,
  handler: () => void,
): ExecutionContext {
  return {
    getType: () => 'http',
    getHandler: () => handler,
    getClass: () => controllerClass,
  } as unknown as ExecutionContext;
}

const memberOnlyContext = httpContextFor(
  MemberOnlyController,
  memberOnlyHandler,
);

function run(
  interceptor: StudioArtistTitleInterceptor,
  body: unknown,
  context: ExecutionContext = memberOnlyContext,
): Promise<unknown> {
  const handler: CallHandler = { handle: () => of(body) };
  return lastValueFrom(interceptor.intercept(context, handler));
}

describe('StudioArtistTitleInterceptor', () => {
  it('titles a linked bare-named artist after its owner', async () => {
    const body = { artist: artistRef(LINKED_POET_ID, 'Poet', 'poet') };
    const { interceptor, query } = buildInterceptor([
      linkedOwnerRow(LINKED_POET_ID, 'handle-0b6f', 'Tiago Costa'),
    ]);

    const result = (await run(interceptor, body)) as typeof body;

    expect(result.artist.name).toBe('Tiago Costa | Poet');
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(STUDIO_ARTIST_OWNER_NAMES_SQL, [
      [LINKED_POET_ID],
      [],
    ]);
    // The loader's object stays as it was built (the landing memo relies on it).
    expect(body.artist.name).toBe('Poet');
  });

  it('reads owner names for linked personas only', () => {
    expect(STUDIO_ARTIST_OWNER_NAMES_SQL).toContain(
      `"persona"."link_visibility" = 'linked'`,
    );
  });

  it('keeps an unlinked bare-named artist as it is', async () => {
    const body = { artist: artistRef(UNLINKED_POET_ID, 'Poet', 'poet') };
    // The owner read filters on linked personas, so an unlinked one returns no row.
    const { interceptor, query } = buildInterceptor([]);

    const result = (await run(interceptor, body)) as typeof body;

    expect(query).toHaveBeenCalledTimes(1);
    expect(result.artist.name).toBe('Poet');
    expect(result).toBe(body);
  });

  it('keeps a chosen name as it is and reads nothing', async () => {
    const body = {
      artist: artistRef(CHOSEN_NAME_ID, 'Night Shift', 'musician'),
    };
    const { interceptor, query } = buildInterceptor([]);

    const result = await run(interceptor, body);

    expect(query).not.toHaveBeenCalled();
    expect(result).toBe(body);
  });

  it('runs no query for a response with no artist reference', async () => {
    const body = {
      items: [{ id: LINKED_POET_ID, title: 'Poet' }],
      nextCursor: null,
    };
    const { interceptor, query } = buildInterceptor([]);

    const result = await run(interceptor, body);

    expect(query).not.toHaveBeenCalled();
    expect(result).toBe(body);
  });

  it('titles artists inside nested arrays with one batched read', async () => {
    const body = {
      shelves: [
        [{ release: { artist: artistRef(LINKED_POET_ID, 'Poet', 'poet') } }],
        [
          {
            release: {
              artist: artistRef(LINKED_MUSICIAN_ID, 'musician', 'musician'),
            },
          },
          {
            release: {
              artist: artistRef(CHOSEN_NAME_ID, 'Night Shift', 'musician'),
            },
          },
        ],
      ],
    };
    const { interceptor, query } = buildInterceptor([
      linkedOwnerRow(LINKED_POET_ID, 'handle-0b6f', 'Tiago Costa'),
      linkedOwnerRow(LINKED_MUSICIAN_ID, 'handle-3e9a', 'Philippine'),
    ]);

    const result = (await run(interceptor, body)) as typeof body;

    expect(query).toHaveBeenCalledTimes(1);
    const [, queryParameters] = query.mock.calls[0] as [string, string[][]];
    expect([...(queryParameters[0] ?? [])].sort()).toEqual(
      [LINKED_POET_ID, LINKED_MUSICIAN_ID].sort(),
    );
    const [firstShelf, secondShelf] = result.shelves;
    expect(firstShelf?.[0]?.release.artist.name).toBe('Tiago Costa | Poet');
    expect(secondShelf?.[0]?.release.artist.name).toBe('Philippine | Musician');
    expect(secondShelf?.[1]?.release.artist.name).toBe('Night Shift');
    // An untouched branch is shared as it is.
    expect(secondShelf?.[1]).toBe(body.shelves[1]?.[1]);
  });

  it('keeps a linked landing persona bare on the public landing and reads no owner', async () => {
    const body = {
      artists: [
        {
          id: 'card-1',
          artist: {
            name: 'DJ',
            handle: 'river-dj',
            kind: 'dj',
            avatarUrl: null,
          },
        },
      ],
    };
    const { interceptor, query } = buildInterceptor([
      linkedOwnerRow(LINKED_POET_ID, 'river-dj', 'Tiago Costa'),
    ]);
    const publicLandingContext = httpContextFor(
      PublicLandingController,
      publicLandingHandler,
    );

    const result = (await run(
      interceptor,
      body,
      publicLandingContext,
    )) as typeof body;

    expect(query).not.toHaveBeenCalled();
    expect(result).toBe(body);
    expect(result.artists[0]?.artist.name).toBe('DJ');
    expect(JSON.stringify(result)).not.toContain('Tiago Costa');
  });

  it('keeps every artist bare under a class-level @Public()', async () => {
    const body = { artist: artistRef(LINKED_POET_ID, 'Poet', 'poet') };
    const { interceptor, query } = buildInterceptor([
      linkedOwnerRow(LINKED_POET_ID, 'handle-0b6f', 'Tiago Costa'),
    ]);
    const publicClassContext = httpContextFor(
      PublicClassController,
      publicClassHandler,
    );

    const result = (await run(
      interceptor,
      body,
      publicClassContext,
    )) as typeof body;

    expect(query).not.toHaveBeenCalled();
    expect(result.artist.name).toBe('Poet');
  });

  it('titles a persona by handle on a member-only route when it carries no id', async () => {
    const body = {
      artists: [
        {
          id: 'card-1',
          artist: {
            name: 'Poet',
            handle: 'river-poet',
            kind: 'poet',
            avatarUrl: null,
          },
        },
      ],
    };
    const { interceptor, query } = buildInterceptor([
      linkedOwnerRow(LINKED_POET_ID, 'river-poet', 'Tiago Costa'),
    ]);

    const result = (await run(interceptor, body)) as typeof body;

    expect(query).toHaveBeenCalledWith(STUDIO_ARTIST_OWNER_NAMES_SQL, [
      [],
      ['river-poet'],
    ]);
    expect(result.artists[0]?.artist.name).toBe('Tiago Costa | Poet');
  });

  it('moves a sibling artistName along with its retitled artist', async () => {
    const body = {
      track: {
        artist: artistRef(LINKED_POET_ID, 'Poet', 'poet'),
        artistName: 'Poet',
      },
    };
    const { interceptor } = buildInterceptor([
      linkedOwnerRow(LINKED_POET_ID, 'handle-0b6f', 'Tiago Costa'),
    ]);

    const result = (await run(interceptor, body)) as typeof body;

    expect(result.track.artistName).toBe('Tiago Costa | Poet');
  });

  it('keeps the stored names when the owner read fails', async () => {
    const body = { artist: artistRef(LINKED_POET_ID, 'Poet', 'poet') };
    const query = jest
      .fn()
      .mockRejectedValue(new Error('connection terminated'));
    const interceptor = new StudioArtistTitleInterceptor(
      { query } as unknown as DataSource,
      new Reflector(),
    );

    const result = await run(interceptor, body);

    expect(result).toBe(body);
  });
});
