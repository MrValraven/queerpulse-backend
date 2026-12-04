import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { MediaCropsModule } from '../media-crops/media-crops.module';
import { MediaReferencesModule } from '../media-references/media-references.module';
import { Message } from '../messaging/entities/message.entity';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';
import { User } from '../users/entities/user.entity';
import { FilesController } from './files.controller';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { StorageMaintenanceService } from './storage-maintenance.service';
import { PersonaStorageKey } from './entities/persona-storage-key.entity';
import { StudioAudioUpload } from './entities/studio-audio-upload.entity';
import { MemberStorageKey } from './entities/member-storage-key.entity';
import { MemberStorageKeysService } from './member-storage-keys.service';
import { PersonaImageKeysService } from './persona-image-keys.service';
import { PresignByteQuotaService } from './presign-byte-quota.service';
import { SlotPhotoKeysService } from './slot-photo-keys.service';
import { IMAGE_SLOT_PROVIDERS } from './image-slot/image-slot.providers';
import { ImageSlots } from './image-slot/image-slots.service';
import { StorageService } from './storage.service';
import { StudioAudioUploadsService } from './studio-audio-uploads.service';
import { UploadsController } from './uploads.controller';
import { UserPresignThrottlerGuard } from './user-presign-throttler.guard';

@Module({
  // `User` is registered so `FilesController` can look up the OWNER embedded in
  // a storage key and refuse to serve a suspended/banned member's media to
  // ordinary viewers (its own `forFeature`, mirroring how other modules
  // register their own `User` copy rather than importing `UsersModule`).
  // `Message` is registered the same way so `FilesController` can scope a
  // `message-image` key to its conversation's participants (security review M7)
  // and `StorageMaintenanceService` can tell an orphaned attachment from a
  // referenced one (M10) — a direct repository query, never an import of
  // `MessagingModule`, so no module cycle. `MediaReferencesModule` supplies the
  // `MediaReferenceResolver` the orphan sweep uses to answer "is this key
  // referenced by any image column?". `MediaCropsModule` supplies
  // `MediaCropService` for `POST /uploads/crop`. `PersonaStorageKey` (T17)
  // records which persona each persona-scoped key belongs to, read by both
  // controllers and written by `PersonaImageKeysService`. `StudioAudioUpload`
  // (Studio v1) records which persona each Studio audio key was presigned for,
  // written by `StudioAudioUploadsService` and read by the Studio module.
  // `MemberStorageKey` (SEC-136) records which member each owner-free
  // avatar key belongs to, written and read by `MemberStorageKeysService`.
  imports: [
    TypeOrmModule.forFeature([
      User,
      Message,
      PersonaStorageKey,
      StudioAudioUpload,
      MemberStorageKey,
      // Read-only: both controllers ask whether a caller who is not an Admin
      // holds the `vj_operator` grant that opens the VJ upload kinds and the
      // VJ keys they serve.
      UserStaffRole,
    ]),
    MediaCropsModule,
    MediaReferencesModule,
  ],
  controllers: [UploadsController, FilesController],
  providers: [
    StorageService,
    PersonaImageKeysService,
    StudioAudioUploadsService,
    MemberStorageKeysService,
    StorageMaintenanceService,
    UserPresignThrottlerGuard,
    OptionalJwtAuthGuard,
    // SEC-44: the per-member daily presign byte allowance, in memory.
    PresignByteQuotaService,
    // SEC-160: copy on write for photo slots (community posts, listings).
    SlotPhotoKeysService,
    // The image slot module: ownership, public photo rule, copy into the
    // slot kind, discard on a failed save and retire on commit.
    ...IMAGE_SLOT_PROVIDERS,
  ],
  exports: [
    StorageService,
    PersonaImageKeysService,
    StudioAudioUploadsService,
    MemberStorageKeysService,
    SlotPhotoKeysService,
    ImageSlots,
  ],
})
export class StorageModule {}
