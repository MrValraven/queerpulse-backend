import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { StorageModule } from '../storage/storage.module';
import { PublicCopy } from './entities/public-copy.entity';
import { PublicCopiesService } from './public-copies.service';

/**
 * Members-only images: the public copies a signed-out visitor sees. Feature
 * modules with a public surface import this module for `PublicCopiesService`.
 * The dependency runs one way: `StorageModule` never imports this module,
 * and reads `public_copies` through plain SQL (the files route through
 * `isServablePublicCopyKey`, the orphan sweep through its own lookup).
 */
@Module({
  imports: [TypeOrmModule.forFeature([PublicCopy]), StorageModule],
  providers: [PublicCopiesService],
  exports: [PublicCopiesService],
})
export class PublicCopiesModule {}
