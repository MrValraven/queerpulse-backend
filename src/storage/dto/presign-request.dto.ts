import { IsIn, IsInt, IsUUID, Min, ValidateIf } from 'class-validator';
import {
  ALLOWED_DOCUMENT_TYPES,
  ALLOWED_IMAGE_TYPES,
  ALLOWED_STUDIO_AUDIO_TYPES,
  ALLOWED_VJ_CLIP_TYPES,
  CINEMA_CAPTION_UPLOAD_TYPES,
} from '../upload-content-types';
import { UPLOAD_KINDS, UploadKind } from '../upload-kinds';

// Every content type accepted by ANY upload kind through this one endpoint —
// `StorageService.presignImageUpload` re-checks against the narrower
// per-KIND table (image vs. document) once `kind` is known, so this union is
// deliberately permissive at the DTO layer; it only rejects a value neither
// table would ever accept. The VJ clip table adds video/mp4 and video/webm.
const ALLOWED_UPLOAD_CONTENT_TYPES: readonly string[] = [
  ...ALLOWED_IMAGE_TYPES,
  ...ALLOWED_DOCUMENT_TYPES,
  ...ALLOWED_STUDIO_AUDIO_TYPES,
  ...ALLOWED_VJ_CLIP_TYPES,
  // Cinema v1: WebVTT caption files (`cinema-captions` only).
  ...Object.keys(CINEMA_CAPTION_UPLOAD_TYPES),
];

// Body for the unified `POST /uploads/presign`. `byteSize` lets the server
// reject an over-cap upload before minting a signature (see
// `queerpulse/src/features/members/api/uploads.api.ts` for the canonical
// frontend contract this mirrors).
export class PresignRequestDto {
  @IsIn(UPLOAD_KINDS)
  kind!: UploadKind;

  @IsIn(ALLOWED_UPLOAD_CONTENT_TYPES)
  contentType!: string;

  @IsInt()
  @Min(1)
  byteSize!: number;

  // Studio v1: the persona a `studio_audio` upload belongs to. Required for
  // that kind; `UploadsController.presign` refuses it on every other kind.
  @ValidateIf((body: PresignRequestDto) => body.kind === 'studio_audio')
  @IsUUID()
  subprofileId?: string;
}
