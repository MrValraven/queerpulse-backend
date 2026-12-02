import { CurrentUserData } from '../auth/decorators/current-user.decorator';
import { StudioCatalogService } from './studio-catalog.service';
import { StudioListeningController } from './studio-listening.controller';
import { StudioPlayGate } from './studio-play-gate';
import { StudioPlaylistReadsService } from './studio-playlist-reads.service';
import { encodeStudioSearchCursor } from './studio-search-cursor';

const VIEWER = { userId: 'viewer-1' } as CurrentUserData;
const PERSONA_ID = 'b1000000-0000-4000-8000-000000000001';
const TRACK_ID = 'b1000000-0000-4000-8000-000000000002';
const playlistCard = { id: 'playlist-1' };
const STREAM = {
  url: 'https://audio.example/signed',
  expiresAt: '2026-12-02T12:15:00.000Z',
};

describe('StudioListeningController', () => {
  let catalog: {
    listReleases: jest.Mock;
    listGenres: jest.Mock;
    listMoods: jest.Mock;
    listFormats: jest.Mock;
    search: jest.Mock;
    searchPage: jest.Mock;
    getArtist: jest.Mock;
    getTracks: jest.Mock;
    getTrackByLink: jest.Mock;
    getStream: jest.Mock;
  };
  let playGate: { recordIssuedStream: jest.Mock };
  let playlistReads: {
    searchPlaylists: jest.Mock;
    searchPlaylistsPage: jest.Mock;
    listForArtistView: jest.Mock;
  };
  let controller: StudioListeningController;

  beforeEach(() => {
    catalog = {
      listReleases: jest.fn().mockResolvedValue({ items: [] }),
      listGenres: jest.fn().mockResolvedValue({ genres: ['fado'], covers: {} }),
      listMoods: jest.fn().mockResolvedValue({ moods: ['tender'], covers: {} }),
      listFormats: jest
        .fn()
        .mockResolvedValue({ formats: ['music', 'podcast'] }),
      search: jest
        .fn()
        .mockResolvedValue({ releases: [], tracks: [], artists: [] }),
      searchPage: jest.fn().mockResolvedValue({
        releases: [],
        tracks: [],
        artists: [],
        nextCursor: 'next-page',
      }),
      getArtist: jest.fn().mockResolvedValue({ artist: { id: PERSONA_ID } }),
      getTracks: jest.fn().mockResolvedValue({ items: [] }),
      getTrackByLink: jest.fn().mockResolvedValue({ id: TRACK_ID }),
      getStream: jest.fn().mockResolvedValue(STREAM),
    };
    playGate = { recordIssuedStream: jest.fn() };
    playlistReads = {
      searchPlaylists: jest.fn().mockResolvedValue([playlistCard]),
      searchPlaylistsPage: jest
        .fn()
        .mockResolvedValue({ items: [playlistCard], nextCursor: null }),
      listForArtistView: jest.fn().mockResolvedValue([playlistCard]),
    };
    controller = new StudioListeningController(
      catalog as unknown as StudioCatalogService,
      playlistReads as unknown as StudioPlaylistReadsService,
      playGate as unknown as StudioPlayGate,
    );
  });

  // ENG-726: a play counts only against a stream issued to that member.
  it('records the issued-stream marker when it hands out a stream', async () => {
    await expect(controller.getStream(VIEWER, TRACK_ID)).resolves.toBe(STREAM);
    expect(catalog.getStream).toHaveBeenCalledWith('viewer-1', TRACK_ID);
    expect(playGate.recordIssuedStream).toHaveBeenCalledWith(
      'viewer-1',
      TRACK_ID,
      STREAM.expiresAt,
    );
  });

  it('records no marker when the stream is refused', async () => {
    catalog.getStream.mockRejectedValue(new Error('Track not found'));
    await expect(controller.getStream(VIEWER, TRACK_ID)).rejects.toThrow(
      'Track not found',
    );
    expect(playGate.recordIssuedStream).not.toHaveBeenCalled();
  });

  it('reads a batch of tracks for the viewer, in the order asked', async () => {
    await expect(
      controller.getTracks(VIEWER, { ids: ['track-b', 'track-a'] }),
    ).resolves.toEqual({ items: [] });
    expect(catalog.getTracks).toHaveBeenCalledWith('viewer-1', [
      'track-b',
      'track-a',
    ]);
  });

  // Studio readable links: the pipe hands the parsed link param through.
  it('reads one track through its link param', async () => {
    await expect(
      controller.getTrack(VIEWER, { kind: 'id', id: TRACK_ID }),
    ).resolves.toEqual({ id: TRACK_ID });
    expect(catalog.getTrackByLink).toHaveBeenCalledWith('viewer-1', {
      kind: 'id',
      id: TRACK_ID,
    });
  });

  it('passes the genre and the mood to the home feed', async () => {
    await controller.listReleases(VIEWER, {
      cursor: 'abc',
      genre: 'fado',
      mood: 'tender',
    });
    expect(catalog.listReleases).toHaveBeenCalledWith('viewer-1', 'abc', {
      genre: 'fado',
      mood: 'tender',
    });
  });

  it('serves the moods the viewer can hear', async () => {
    await expect(controller.listMoods(VIEWER)).resolves.toEqual({
      moods: ['tender'],
      covers: {},
    });
    expect(catalog.listMoods).toHaveBeenCalledWith('viewer-1');
  });

  it('serves the genres the viewer can hear', async () => {
    await expect(controller.listGenres(VIEWER)).resolves.toEqual({
      genres: ['fado'],
      covers: {},
    });
  });

  it('adds public playlists to an all search, with no cursor', async () => {
    const result = await controller.search(VIEWER, {
      q: 'night',
      type: 'all',
      genre: 'fado',
    });
    expect(catalog.search).toHaveBeenCalledWith('viewer-1', 'night', 'all', {
      genre: 'fado',
      mood: undefined,
    });
    expect(playlistReads.searchPlaylists).toHaveBeenCalledWith(
      'viewer-1',
      'night',
    );
    expect(result.playlists).toEqual([playlistCard]);
    expect(result).not.toHaveProperty('nextCursor');
  });

  // ENG-05: a single type pages by cursor.
  it('pages a playlists search on its own, with the cursor offset', async () => {
    const result = await controller.search(VIEWER, {
      q: 'night',
      type: 'playlists',
      cursor: encodeStudioSearchCursor(20),
    });
    expect(playlistReads.searchPlaylistsPage).toHaveBeenCalledWith(
      'viewer-1',
      'night',
      20,
    );
    expect(catalog.search).not.toHaveBeenCalled();
    expect(catalog.searchPage).not.toHaveBeenCalled();
    expect(result).toEqual({
      releases: [],
      tracks: [],
      artists: [],
      playlists: [playlistCard],
      nextCursor: null,
    });
  });

  it('answers an empty playlist list for a release search, without asking for playlists', async () => {
    const result = await controller.search(VIEWER, {
      q: 'night',
      type: 'releases',
    });
    expect(playlistReads.searchPlaylists).not.toHaveBeenCalled();
    expect(playlistReads.searchPlaylistsPage).not.toHaveBeenCalled();
    expect(catalog.searchPage).toHaveBeenCalledWith(
      'viewer-1',
      'night',
      'releases',
      { genre: undefined, mood: undefined, format: undefined },
      0,
    );
    expect(result.playlists).toEqual([]);
    expect(result.nextCursor).toBe('next-page');
  });

  it('reads a malformed cursor as the first page', async () => {
    await controller.search(VIEWER, {
      q: 'night',
      type: 'tracks',
      cursor: 'not-a-cursor',
    });
    expect(catalog.searchPage).toHaveBeenCalledWith(
      'viewer-1',
      'night',
      'tracks',
      expect.any(Object),
      0,
    );
  });

  it('reads a search with no type as all', async () => {
    await controller.search(VIEWER, { q: 'night' });
    expect(catalog.search).toHaveBeenCalledWith('viewer-1', 'night', 'all', {
      genre: undefined,
      mood: undefined,
    });
  });

  it('adds the persona playlists to the artist page once the artist is visible', async () => {
    const artist = await controller.getArtist(VIEWER, PERSONA_ID);
    expect(artist.playlists).toEqual([playlistCard]);
    expect(playlistReads.listForArtistView).toHaveBeenCalledWith(
      'viewer-1',
      PERSONA_ID,
    );
    const artistOrder = catalog.getArtist.mock.invocationCallOrder[0] ?? 0;
    const playlistsOrder =
      playlistReads.listForArtistView.mock.invocationCallOrder[0] ?? 0;
    expect(artistOrder).toBeLessThan(playlistsOrder);
  });

  // Studio artist kinds.
  it('serves the formats the viewer can hear', async () => {
    await expect(controller.listFormats(VIEWER)).resolves.toEqual({
      formats: ['music', 'podcast'],
    });
    expect(catalog.listFormats).toHaveBeenCalledWith('viewer-1');
  });

  it('passes the format to the home feed and to search', async () => {
    await controller.listReleases(VIEWER, { format: 'podcast' });
    expect(catalog.listReleases).toHaveBeenCalledWith('viewer-1', undefined, {
      genre: undefined,
      mood: undefined,
      format: 'podcast',
    });
    await controller.search(VIEWER, {
      q: 'lisbon',
      type: 'artists',
      format: 'spoken_word',
    });
    expect(catalog.searchPage).toHaveBeenCalledWith(
      'viewer-1',
      'lisbon',
      'artists',
      {
        genre: undefined,
        mood: undefined,
        format: 'spoken_word',
      },
      0,
    );
  });
});
