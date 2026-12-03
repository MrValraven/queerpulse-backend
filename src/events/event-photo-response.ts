import { toImageUrl } from '../common/image-url';
import { MemberLookup, MemberRef } from '../common/member-ref';
import type { CropRect } from '../media-crops/crop-rect';
import { cropFor } from '../media-crops/crop-response';
import { EventPhoto } from './entities/event-photo.entity';

export interface EventPhotoView {
  id: string;
  /**
   * The photo's own `GET /files/<key>` address. That route authorizes every
   * load and streams the bytes with `private, no-store`, so the URL alone
   * opens nothing for a caller the route refuses.
   */
  url: string;
  /** Crop rect for the photo, when the uploader/organizer reframed it. */
  crop?: CropRect;
  uploader: MemberRef | null;
  caption: string | null;
  createdAt: string;
}

// Members-only images (S2): each photo is addressed through `toImageUrl`, the
// authorizing `/files` route, so no bucket URL anyone could open for its
// lifetime reaches the browser. Uploaders resolve to `MemberRef` in one
// lookup. Mapped by hand: this codebase has no global serializer. `crops` is
// a pre-loaded lookup (the caller batches ONE `MediaCropService.getMany`
// before calling this).
export async function toEventPhotoViews(
  photos: EventPhoto[],
  memberLookup: MemberLookup,
  crops: Map<string, CropRect> = new Map(),
): Promise<EventPhotoView[]> {
  // `uploaderId` is nullable (an uploader who erased their account leaves the
  // photo standing with a NULL uploader: the FK is `ON DELETE SET NULL`), so drop
  // the NULLs before the lookup and render those photos with no uploader ref.
  const uploaderIds = photos
    .map((photo) => photo.uploaderId)
    .filter((uploaderId): uploaderId is string => uploaderId !== null);
  const uploaderRefs = await memberLookup.byUserIds(uploaderIds);
  return photos.map((photo) => ({
    id: photo.id,
    // invariant: `storageKey` is a `gathering-photos/` storage key (the
    // attach path refuses any other prefix), which `toImageUrl` always maps.
    url: toImageUrl(photo.storageKey)!,
    crop: cropFor(photo.storageKey, crops),
    uploader:
      photo.uploaderId !== null
        ? (uploaderRefs.get(photo.uploaderId) ?? null)
        : null,
    caption: photo.caption,
    createdAt: photo.createdAt.toISOString(),
  }));
}
