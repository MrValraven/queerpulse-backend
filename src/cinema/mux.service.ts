import {
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Mux from '@mux/mux-node';

// Cap how long any single Mux API call can hang. The SDK's default is 1 minute
// and it retries timeouts, so without this a stalled Mux request could tie up a
// handler far longer than a member-facing route should wait.
const MUX_REQUEST_TIMEOUT_MS = 15_000;

const TOKEN_TTL_FLOOR_SECONDS = 3600; // 1 hour
const TOKEN_TTL_CAP_SECONDS = 43_200; // 12 hours
const TOKEN_TTL_GRACE_SECONDS = 1800; // 30 min past the title's duration

export type UploadState = {
  status: string;
  assetId: string | null;
};

export type AssetState = {
  status: 'preparing' | 'ready' | 'errored';
  playbackId: string | null;
  durationSeconds: number | null;
  aspectRatio: string | null;
  errorMessage: string | null;
  /** True when the asset carries a picture, false when its track list has no
   *  video track. Null when Mux sent no `tracks` list at all (an errored or
   *  still preparing asset), so nothing is refused on missing data. */
  hasVideoTrack: boolean | null;
};

/** True when a Mux track list holds a video track. Shared by `getAsset` and
 *  the `video.asset.ready` webhook mapping. */
export function hasVideoTrackIn(tracks: readonly { type?: string }[]): boolean {
  return tracks.some((track) => track.type === 'video');
}

export type MuxTextTrackInput = {
  url: string;
  languageCode: string;
  name: string;
  isClosedCaptions: boolean;
  passthrough: string;
};

export type MuxTextTrackState = {
  trackId: string;
  status: 'preparing' | 'ready' | 'errored' | 'deleted';
  passthrough: string | null;
};

export type PlaybackTokens = {
  hlsUrl: string;
  posterUrl: string;
  storyboardUrl: string;
  expiresAt: Date;
};

// The only file that talks to the Mux SDK: everything else in the module
// depends on these methods, which is also the seam for a future provider swap.
@Injectable()
export class MuxService {
  private readonly logger = new Logger(MuxService.name);
  private client: Mux | null = null;

  constructor(private readonly config: ConfigService) {}

  /**
   * Mints a Mux direct upload. `options.timeoutSeconds` is sent to Mux as
   * `timeout` only when given (a submission's film file passes 24 hours);
   * without it Mux keeps its own default of 1 hour.
   *
   * ENG-724: Mux direct uploads take no byte size limit and Mux never reports
   * the source file's size, so the 20 GB cap can only be checked against the
   * declared size. Mux bills a stored asset by minutes and resolution tier,
   * so the cost of a file is bounded by the 4 hour duration cap (checked when
   * the asset is ready, `cinema_video_too_long`) and by the resolution tier
   * pinned here to 1080p, which also holds if the account default changes.
   */
  async createDirectUpload(
    passthrough: string,
    options?: { timeoutSeconds?: number },
  ): Promise<{ uploadId: string; uploadUrl: string }> {
    const timeoutSeconds = options?.timeoutSeconds;
    const upload = await this.mux().video.uploads.create({
      cors_origin: this.config.get<string>(
        'app.frontendUrl',
        'http://localhost:5173',
      ),
      new_asset_settings: {
        playback_policy: ['signed'],
        video_quality: 'basic',
        max_resolution_tier: '1080p',
        passthrough,
      },
      ...(timeoutSeconds !== undefined ? { timeout: timeoutSeconds } : {}),
    });
    if (!upload.url) {
      throw new InternalServerErrorException(
        'Mux returned a direct upload without a URL',
      );
    }
    return { uploadId: upload.id, uploadUrl: upload.url };
  }

  async getUpload(uploadId: string): Promise<UploadState> {
    const upload = await this.mux().video.uploads.retrieve(uploadId);
    return { status: upload.status, assetId: upload.asset_id ?? null };
  }

  async getAsset(assetId: string): Promise<AssetState> {
    const asset = await this.mux().video.assets.retrieve(assetId);
    return {
      status: asset.status,
      playbackId: asset.playback_ids?.[0]?.id ?? null,
      durationSeconds:
        asset.duration != null ? Math.round(asset.duration) : null,
      aspectRatio: asset.aspect_ratio ?? null,
      errorMessage: asset.errors?.messages?.length
        ? asset.errors.messages.join('; ')
        : null,
      hasVideoTrack: Array.isArray(asset.tracks)
        ? hasVideoTrackIn(asset.tracks)
        : null,
    };
  }

  /**
   * Deletes one playback id of an asset, so every token already signed for it
   * stops working at Mux. Idempotent: an asset or playback id Mux no longer
   * knows (404) is a no-op. Any other failure is thrown for the caller.
   */
  async deletePlaybackId(assetId: string, playbackId: string): Promise<void> {
    try {
      await this.mux().video.assets.deletePlaybackId(assetId, playbackId);
    } catch (err) {
      if ((err as { status?: number })?.status === 404) {
        return; // already gone, deletion is idempotent
      }
      throw err;
    }
  }

  /** Adds a fresh signed playback id to an asset and answers its id. Throws
   *  the raw SDK error when Mux refuses. */
  async createSignedPlaybackId(assetId: string): Promise<string> {
    const playback = await this.mux().video.assets.createPlaybackId(assetId, {
      policy: 'signed',
    });
    if (!playback.id) {
      throw new InternalServerErrorException(
        'Mux returned a playback id without an id',
      );
    }
    return playback.id;
  }

  async deleteAsset(assetId: string): Promise<void> {
    try {
      await this.mux().video.assets.delete(assetId);
    } catch (err) {
      if ((err as { status?: number })?.status === 404) {
        return; // already gone, deletion is idempotent
      }
      throw err;
    }
  }

  /**
   * Cancels a direct upload still waiting for its file, so a late PUT creates
   * no asset. Idempotent: an upload Mux no longer knows (404), or one that
   * already finished, errored, timed out or was cancelled (Mux refuses the
   * cancel with a 4xx once the upload leaves `waiting`), is a no-op. Any other
   * failure is thrown for the caller's best-effort handling.
   */
  async cancelDirectUpload(uploadId: string): Promise<void> {
    try {
      await this.mux().video.uploads.cancel(uploadId);
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 404) {
        return; // already gone
      }
      if (status !== undefined && status >= 400 && status < 500) {
        const upload = await this.getUpload(uploadId);
        if (upload.status !== 'waiting') {
          return; // already finished, nothing left to cancel
        }
      }
      throw err;
    }
  }

  // Text-track methods throw the raw SDK error; callers map it to
  // cinema_mux_unavailable.
  async createTextTrack(
    assetId: string,
    input: MuxTextTrackInput,
  ): Promise<{ trackId: string }> {
    const track = await this.mux().video.assets.createTrack(assetId, {
      url: input.url,
      type: 'text',
      text_type: 'subtitles',
      language_code: input.languageCode,
      name: input.name,
      closed_captions: input.isClosedCaptions,
      passthrough: input.passthrough,
    });
    if (!track.id) {
      throw new InternalServerErrorException(
        'Mux returned a text track without an id',
      );
    }
    return { trackId: track.id };
  }

  async deleteTrack(assetId: string, trackId: string): Promise<void> {
    try {
      await this.mux().video.assets.deleteTrack(assetId, trackId);
    } catch (err) {
      if ((err as { status?: number })?.status === 404) {
        return; // already gone, deletion is idempotent
      }
      throw err;
    }
  }

  async listTextTracks(assetId: string): Promise<MuxTextTrackState[]> {
    const asset = await this.mux().video.assets.retrieve(assetId);
    const textTracks: MuxTextTrackState[] = [];
    for (const track of asset.tracks ?? []) {
      if (track.type !== 'text' || !track.id) continue;
      textTracks.push({
        trackId: track.id,
        status: track.status ?? 'preparing',
        passthrough: track.passthrough ?? null,
      });
    }
    return textTracks;
  }

  async signPlaybackTokens(
    playbackId: string,
    durationSeconds: number | null,
  ): Promise<PlaybackTokens> {
    const keyId = this.requireConfig('mux.signingKeyId');
    const keySecret = this.requireConfig('mux.signingPrivateKey');
    const ttlSeconds = Math.min(
      Math.max(
        (durationSeconds ?? 0) + TOKEN_TTL_GRACE_SECONDS,
        TOKEN_TTL_FLOOR_SECONDS,
      ),
      TOKEN_TTL_CAP_SECONDS,
    );
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
    const sign = (type: 'video' | 'thumbnail' | 'storyboard') =>
      this.mux().jwt.signPlaybackId(playbackId, {
        keyId,
        keySecret,
        expiration: `${ttlSeconds}s`,
        type,
      });
    const [video, thumbnail, storyboard] = await Promise.all([
      sign('video'),
      sign('thumbnail'),
      sign('storyboard'),
    ]);
    return {
      hlsUrl: `https://stream.mux.com/${playbackId}.m3u8?token=${video}`,
      posterUrl: `https://image.mux.com/${playbackId}/thumbnail.webp?token=${thumbnail}`,
      storyboardUrl: `https://image.mux.com/${playbackId}/storyboard.vtt?token=${storyboard}`,
      expiresAt,
    };
  }

  async verifyWebhook(
    rawBody: string,
    headers: Record<string, unknown>,
  ): Promise<unknown> {
    const secret = this.requireConfig('mux.webhookSecret');
    try {
      // unwrap is async in SDK v14 (WebCrypto HMAC), must await here so
      // signature failures are caught and mapped, not left as rejections.
      return await this.mux().webhooks.unwrap(
        rawBody,
        headers as Record<string, string>,
        secret,
      );
    } catch {
      throw new ForbiddenException('Invalid webhook signature');
    }
  }

  private mux(): Mux {
    if (!this.client) {
      this.client = new Mux({
        tokenId: this.requireConfig('mux.tokenId'),
        tokenSecret: this.requireConfig('mux.tokenSecret'),
        timeout: MUX_REQUEST_TIMEOUT_MS,
      });
    }
    return this.client;
  }

  private requireConfig(key: string): string {
    const value = this.config.get<string>(key);
    if (!value) {
      // Log the exact missing key for operators; never leak internal config
      // key names (MUX_*) to API clients.
      this.logger.error(`Mux is not configured (missing ${key})`);
      throw new InternalServerErrorException('Video service is not configured');
    }
    return value;
  }
}
