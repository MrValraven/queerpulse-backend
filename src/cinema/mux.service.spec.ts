import {
  ForbiddenException,
  InternalServerErrorException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { MuxService } from './mux.service';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const WEBHOOK_SECRET = 'test-webhook-secret';

const baseConfig: Record<string, string | undefined> = {
  'mux.tokenId': 'test-token-id',
  'mux.tokenSecret': 'test-token-secret',
  'mux.webhookSecret': WEBHOOK_SECRET,
  'mux.signingKeyId': 'test-signing-key',
  'mux.signingPrivateKey': Buffer.from(privateKey).toString('base64'),
  'app.frontendUrl': 'http://localhost:5173',
};

function decodeJwtPayload(token: string): Record<string, unknown> {
  return JSON.parse(
    Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'),
  ) as Record<string, unknown>;
}

function extractToken(url: string): string {
  return new URL(url).searchParams.get('token') as string;
}

async function makeService(
  overrides: Record<string, string | undefined> = {},
): Promise<MuxService> {
  const values = { ...baseConfig, ...overrides };
  const config = {
    get: jest.fn((key: string, def?: unknown) => values[key] ?? def),
  };
  const module: TestingModule = await Test.createTestingModule({
    providers: [MuxService, { provide: ConfigService, useValue: config }],
  }).compile();
  return module.get(MuxService);
}

describe('MuxService.signPlaybackTokens', () => {
  it('signs video/thumbnail/storyboard tokens with the right claims', async () => {
    const service = await makeService();
    const tokens = await service.signPlaybackTokens('play-123', 7200);

    expect(tokens.hlsUrl).toContain(
      'https://stream.mux.com/play-123.m3u8?token=',
    );
    expect(tokens.posterUrl).toContain(
      'https://image.mux.com/play-123/thumbnail.webp?token=',
    );
    expect(tokens.storyboardUrl).toContain(
      'https://image.mux.com/play-123/storyboard.vtt?token=',
    );

    const video = decodeJwtPayload(extractToken(tokens.hlsUrl));
    const thumb = decodeJwtPayload(extractToken(tokens.posterUrl));
    const board = decodeJwtPayload(extractToken(tokens.storyboardUrl));
    expect(video.sub).toBe('play-123');
    expect(video.aud).toBe('v');
    expect(thumb.aud).toBe('t');
    expect(board.aud).toBe('s');

    // TTL = duration + 30 min = 9,000 s
    const expectedExp = Math.floor(Date.now() / 1000) + 9000;
    expect(video.exp as number).toBeGreaterThanOrEqual(expectedExp - 30);
    expect(video.exp as number).toBeLessThanOrEqual(expectedExp + 30);
  });

  it('clamps the TTL to a 1 hour floor', async () => {
    const service = await makeService();
    const tokens = await service.signPlaybackTokens('play-123', 600);
    const video = decodeJwtPayload(extractToken(tokens.hlsUrl));
    const expectedExp = Math.floor(Date.now() / 1000) + 3600;
    expect(video.exp as number).toBeGreaterThanOrEqual(expectedExp - 30);
    expect(video.exp as number).toBeLessThanOrEqual(expectedExp + 30);
  });

  it('clamps the TTL to a 12 hour cap', async () => {
    const service = await makeService();
    const tokens = await service.signPlaybackTokens('play-123', 86_400);
    const video = decodeJwtPayload(extractToken(tokens.hlsUrl));
    const expectedExp = Math.floor(Date.now() / 1000) + 43_200;
    expect(video.exp as number).toBeGreaterThanOrEqual(expectedExp - 30);
    expect(video.exp as number).toBeLessThanOrEqual(expectedExp + 30);
  });

  it('uses the 1 hour floor when duration is unknown', async () => {
    const service = await makeService();
    const tokens = await service.signPlaybackTokens('play-123', null);
    const video = decodeJwtPayload(extractToken(tokens.hlsUrl));
    const expectedExp = Math.floor(Date.now() / 1000) + 3600;
    expect(video.exp as number).toBeGreaterThanOrEqual(expectedExp - 30);
    expect(video.exp as number).toBeLessThanOrEqual(expectedExp + 30);
  });

  it('reports expiresAt matching the token exp', async () => {
    const service = await makeService();
    const tokens = await service.signPlaybackTokens('play-123', 7200);
    const video = decodeJwtPayload(extractToken(tokens.hlsUrl));
    expect(
      Math.abs(tokens.expiresAt.getTime() / 1000 - (video.exp as number)),
    ).toBeLessThanOrEqual(2);
  });

  it('throws a 500 when signing config is missing', async () => {
    const service = await makeService({ 'mux.signingKeyId': undefined });
    await expect(
      service.signPlaybackTokens('play-123', 7200),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });
});

describe('MuxService.deleteAsset', () => {
  it('swallows a 404 from Mux', async () => {
    const service = await makeService();
    (service as unknown as { client: unknown }).client = {
      video: {
        assets: { delete: jest.fn().mockRejectedValue({ status: 404 }) },
      },
    };
    await expect(service.deleteAsset('asset-1')).resolves.toBeUndefined();
  });

  it('rethrows non-404 errors', async () => {
    const service = await makeService();
    (service as unknown as { client: unknown }).client = {
      video: {
        assets: { delete: jest.fn().mockRejectedValue({ status: 500 }) },
      },
    };
    await expect(service.deleteAsset('asset-1')).rejects.toEqual({
      status: 500,
    });
  });
});

describe('MuxService playback ids (SEC-127)', () => {
  it('deletes a playback id and swallows a 404', async () => {
    const service = await makeService();
    const deletePlaybackId = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce({ status: 404 });
    (service as unknown as { client: unknown }).client = {
      video: { assets: { deletePlaybackId } },
    };
    await expect(
      service.deletePlaybackId('asset-1', 'playback-1'),
    ).resolves.toBeUndefined();
    await expect(
      service.deletePlaybackId('asset-1', 'playback-1'),
    ).resolves.toBeUndefined();
    expect(deletePlaybackId).toHaveBeenCalledWith('asset-1', 'playback-1');
  });

  it('rethrows a non-404 playback id deletion failure', async () => {
    const service = await makeService();
    (service as unknown as { client: unknown }).client = {
      video: {
        assets: {
          deletePlaybackId: jest.fn().mockRejectedValue({ status: 500 }),
        },
      },
    };
    await expect(
      service.deletePlaybackId('asset-1', 'playback-1'),
    ).rejects.toEqual({ status: 500 });
  });

  it('creates a signed playback id and answers its id', async () => {
    const service = await makeService();
    const createPlaybackId = jest
      .fn()
      .mockResolvedValue({ id: 'playback-2', policy: 'signed' });
    (service as unknown as { client: unknown }).client = {
      video: { assets: { createPlaybackId } },
    };
    await expect(service.createSignedPlaybackId('asset-1')).resolves.toBe(
      'playback-2',
    );
    expect(createPlaybackId).toHaveBeenCalledWith('asset-1', {
      policy: 'signed',
    });
  });
});

describe('MuxService.cancelDirectUpload', () => {
  it('cancels a waiting upload', async () => {
    const service = await makeService();
    const cancel = jest.fn().mockResolvedValue({ id: 'up-1' });
    (service as unknown as { client: unknown }).client = {
      video: { uploads: { cancel } },
    };
    await expect(service.cancelDirectUpload('up-1')).resolves.toBeUndefined();
    expect(cancel).toHaveBeenCalledWith('up-1');
  });

  it('swallows a 404 from Mux', async () => {
    const service = await makeService();
    (service as unknown as { client: unknown }).client = {
      video: {
        uploads: { cancel: jest.fn().mockRejectedValue({ status: 404 }) },
      },
    };
    await expect(service.cancelDirectUpload('up-1')).resolves.toBeUndefined();
  });

  it('treats an upload that already finished as a no-op', async () => {
    const service = await makeService();
    const retrieve = jest
      .fn()
      .mockResolvedValue({ status: 'asset_created', asset_id: 'asset-1' });
    (service as unknown as { client: unknown }).client = {
      video: {
        uploads: {
          cancel: jest.fn().mockRejectedValue({ status: 400 }),
          retrieve,
        },
      },
    };
    await expect(service.cancelDirectUpload('up-1')).resolves.toBeUndefined();
    expect(retrieve).toHaveBeenCalledWith('up-1');
  });

  it('rethrows a 4xx for an upload that is still waiting', async () => {
    const service = await makeService();
    (service as unknown as { client: unknown }).client = {
      video: {
        uploads: {
          cancel: jest.fn().mockRejectedValue({ status: 400 }),
          retrieve: jest
            .fn()
            .mockResolvedValue({ status: 'waiting', asset_id: null }),
        },
      },
    };
    await expect(service.cancelDirectUpload('up-1')).rejects.toEqual({
      status: 400,
    });
  });

  it('rethrows server errors', async () => {
    const service = await makeService();
    (service as unknown as { client: unknown }).client = {
      video: {
        uploads: { cancel: jest.fn().mockRejectedValue({ status: 500 }) },
      },
    };
    await expect(service.cancelDirectUpload('up-1')).rejects.toEqual({
      status: 500,
    });
  });
});

describe('MuxService.createDirectUpload', () => {
  it('sets cors_origin from app.frontendUrl', async () => {
    const service = await makeService({
      'app.frontendUrl': 'https://app.example',
    });
    const create = jest
      .fn()
      .mockResolvedValue({ id: 'up-1', url: 'https://storage.mux.com/put' });
    (service as unknown as { client: unknown }).client = {
      video: { uploads: { create } },
    };
    await service.createDirectUpload('title-uuid');
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ cors_origin: 'https://app.example' }),
    );
  });

  it('requests a signed-policy basic-quality upload and maps the result', async () => {
    const service = await makeService();
    const create = jest
      .fn()
      .mockResolvedValue({ id: 'up-1', url: 'https://storage.mux.com/put' });
    (service as unknown as { client: unknown }).client = {
      video: { uploads: { create } },
    };

    const result = await service.createDirectUpload('title-uuid');

    expect(create).toHaveBeenCalledWith({
      cors_origin: 'http://localhost:5173',
      new_asset_settings: {
        playback_policy: ['signed'],
        video_quality: 'basic',
        max_resolution_tier: '1080p',
        passthrough: 'title-uuid',
      },
    });
    expect(result).toEqual({
      uploadId: 'up-1',
      uploadUrl: 'https://storage.mux.com/put',
    });
  });

  it('sends a timeout only when asked', async () => {
    const service = await makeService();
    const uploadsCreate = jest
      .fn()
      .mockResolvedValue({ id: 'up-1', url: 'https://storage.mux.com/put' });
    (service as unknown as { client: unknown }).client = {
      video: { uploads: { create: uploadsCreate } },
    };

    const createBodies = (): Record<string, unknown>[] =>
      (uploadsCreate.mock.calls as [Record<string, unknown>][]).map(
        ([body]) => body,
      );

    await service.createDirectUpload('title-1');
    expect(createBodies()[0]).not.toHaveProperty('timeout');

    await service.createDirectUpload('submission:1', { timeoutSeconds: 86400 });
    expect(createBodies()[1]).toMatchObject({
      timeout: 86400,
      cors_origin: 'http://localhost:5173',
      new_asset_settings: {
        playback_policy: ['signed'],
        video_quality: 'basic',
        max_resolution_tier: '1080p',
        passthrough: 'submission:1',
      },
    });

    await service.createDirectUpload('title-1', {});
    expect(createBodies()[2]).not.toHaveProperty('timeout');
  });
});

describe('MuxService.getUpload / getAsset', () => {
  it('maps upload state', async () => {
    const service = await makeService();
    (service as unknown as { client: unknown }).client = {
      video: {
        uploads: {
          retrieve: jest
            .fn()
            .mockResolvedValue({ status: 'asset_created', asset_id: 'as-1' }),
        },
      },
    };
    await expect(service.getUpload('up-1')).resolves.toEqual({
      status: 'asset_created',
      assetId: 'as-1',
    });
  });

  it('maps asset state including rounded duration and first playback id', async () => {
    const service = await makeService();
    (service as unknown as { client: unknown }).client = {
      video: {
        assets: {
          retrieve: jest.fn().mockResolvedValue({
            status: 'ready',
            playback_ids: [{ id: 'pb-1', policy: 'signed' }],
            duration: 7199.62,
            aspect_ratio: '16:9',
            tracks: [
              { id: 'tr-video', type: 'video' },
              { id: 'tr-audio', type: 'audio' },
            ],
          }),
        },
      },
    };
    await expect(service.getAsset('as-1')).resolves.toEqual({
      status: 'ready',
      playbackId: 'pb-1',
      durationSeconds: 7200,
      aspectRatio: '16:9',
      errorMessage: null,
      hasVideoTrack: true,
    });
  });

  it('answers hasVideoTrack false for an asset with only an audio track', async () => {
    const service = await makeService();
    (service as unknown as { client: unknown }).client = {
      video: {
        assets: {
          retrieve: jest.fn().mockResolvedValue({
            status: 'ready',
            playback_ids: [{ id: 'pb-1', policy: 'signed' }],
            duration: 180,
            tracks: [{ id: 'tr-audio', type: 'audio' }],
          }),
        },
      },
    };
    await expect(service.getAsset('as-1')).resolves.toMatchObject({
      status: 'ready',
      hasVideoTrack: false,
    });
  });

  it('answers hasVideoTrack null when the asset carries no tracks list', async () => {
    const service = await makeService();
    (service as unknown as { client: unknown }).client = {
      video: {
        assets: {
          retrieve: jest.fn().mockResolvedValue({
            status: 'preparing',
          }),
        },
      },
    };
    await expect(service.getAsset('as-1')).resolves.toMatchObject({
      status: 'preparing',
      hasVideoTrack: null,
    });
  });

  it('maps errored asset state', async () => {
    const service = await makeService();
    (service as unknown as { client: unknown }).client = {
      video: {
        assets: {
          retrieve: jest.fn().mockResolvedValue({
            status: 'errored',
            errors: {
              type: 'invalid_input',
              messages: ['bad codec', 'no audio'],
            },
          }),
        },
      },
    };
    await expect(service.getAsset('as-1')).resolves.toEqual({
      status: 'errored',
      playbackId: null,
      durationSeconds: null,
      aspectRatio: null,
      errorMessage: 'bad codec; no audio',
      hasVideoTrack: null,
    });
  });
});

describe('MuxService.verifyWebhook', () => {
  const body = JSON.stringify({
    type: 'video.asset.ready',
    data: { id: 'as-1' },
  });

  function signatureFor(payload: string, secret: string): string {
    const timestamp = Math.floor(Date.now() / 1000);
    const digest = createHmac('sha256', secret)
      .update(`${timestamp}.${payload}`)
      .digest('hex');
    return `t=${timestamp},v1=${digest}`;
  }

  it('accepts a correctly signed payload and returns the parsed event', async () => {
    const service = await makeService();
    const event = (await service.verifyWebhook(body, {
      'mux-signature': signatureFor(body, WEBHOOK_SECRET),
    })) as { type: string };
    expect(event.type).toBe('video.asset.ready');
  });

  it('rejects a payload signed with the wrong secret', async () => {
    const service = await makeService();
    await expect(
      service.verifyWebhook(body, {
        'mux-signature': signatureFor(body, 'wrong-secret'),
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('rejects a missing signature header', async () => {
    const service = await makeService();
    await expect(service.verifyWebhook(body, {})).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('throws a 500 when the webhook secret is not configured', async () => {
    const service = await makeService({ 'mux.webhookSecret': undefined });
    await expect(
      service.verifyWebhook(body, {
        'mux-signature': signatureFor(body, WEBHOOK_SECRET),
      }),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });
});

describe('MuxService text tracks', () => {
  const trackInput = {
    url: 'https://bucket/signed',
    languageCode: 'pt-BR',
    name: 'Português (Brasil)',
    isClosedCaptions: true,
    passthrough: 'cap-1',
  };

  async function makeServiceWithAssets(
    assets: Record<string, jest.Mock>,
  ): Promise<MuxService> {
    const service = await makeService();
    (service as unknown as { client: unknown }).client = {
      video: { assets },
    };
    return service;
  }

  it('creates a subtitles text track with the caption id as passthrough', async () => {
    const createTrack = jest.fn().mockResolvedValue({ id: 'trk-1' });
    const service = await makeServiceWithAssets({ createTrack });
    await expect(service.createTextTrack('as-1', trackInput)).resolves.toEqual({
      trackId: 'trk-1',
    });
    expect(createTrack).toHaveBeenCalledWith('as-1', {
      url: 'https://bucket/signed',
      type: 'text',
      text_type: 'subtitles',
      language_code: 'pt-BR',
      name: 'Português (Brasil)',
      closed_captions: true,
      passthrough: 'cap-1',
    });
  });

  it('refuses a created track without an id', async () => {
    const createTrack = jest.fn().mockResolvedValue({});
    const service = await makeServiceWithAssets({ createTrack });
    await expect(service.createTextTrack('as-1', trackInput)).rejects.toThrow(
      'Mux returned a text track without an id',
    );
  });

  it('treats a missing track as already deleted', async () => {
    const deleteTrack = jest.fn().mockRejectedValue({ status: 404 });
    const service = await makeServiceWithAssets({ deleteTrack });
    await expect(service.deleteTrack('as-1', 'trk-1')).resolves.toBeUndefined();
  });

  it('rethrows a non-404 error when deleting a track', async () => {
    const deleteTrack = jest.fn().mockRejectedValue({ status: 500 });
    const service = await makeServiceWithAssets({ deleteTrack });
    await expect(service.deleteTrack('as-1', 'trk-1')).rejects.toEqual({
      status: 500,
    });
  });

  it('lists only text tracks', async () => {
    const retrieve = jest.fn().mockResolvedValue({
      tracks: [
        { id: 'v', type: 'video', status: 'ready' },
        {
          id: 'trk-1',
          type: 'text',
          status: 'preparing',
          passthrough: 'cap-1',
        },
      ],
    });
    const service = await makeServiceWithAssets({ retrieve });
    await expect(service.listTextTracks('as-1')).resolves.toEqual([
      { trackId: 'trk-1', status: 'preparing', passthrough: 'cap-1' },
    ]);
  });
});
