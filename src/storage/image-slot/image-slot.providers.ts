import { IMAGE_SLOT_STORE, StorageImageSlotStore } from './image-slot-store';
import { ImageSlots } from './image-slots.service';

/**
 * The image slot module's providers: the production store, bound to the
 * `IMAGE_SLOT_STORE` port `ImageSlots` injects, and `ImageSlots` itself.
 * `StorageModule` registers and exports them.
 */
export const IMAGE_SLOT_PROVIDERS = [
  StorageImageSlotStore,
  { provide: IMAGE_SLOT_STORE, useExisting: StorageImageSlotStore },
  ImageSlots,
];
