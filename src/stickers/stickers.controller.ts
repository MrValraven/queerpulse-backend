import { Controller, Get, UseGuards } from '@nestjs/common';
import {
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { StickersService } from './stickers.service';
import type { StickerPackResponse } from './sticker-response';

/**
 * The member-facing sticker catalogue, read by the composer's sticker picker.
 *
 * For active members only: the global `JwtAuthGuard` answers a signed-out
 * caller with 401, and the class-level `ActiveMemberGuard` answers a signed-in
 * account that is not active with the coded 403 `ACTIVE_MEMBERSHIP_REQUIRED`.
 * Only an active member can send a sticker, so only an active member needs
 * the catalogue. The PNG bytes are served through `GET /files/*` under the
 * rules of the `sticker` upload kind.
 */
@ApiTags('Stickers')
@Controller('sticker-packs')
@UseGuards(ActiveMemberGuard)
export class StickersController {
  constructor(private readonly stickers: StickersService) {}

  @Get()
  @ApiOperation({ summary: 'List every published sticker pack (members only)' })
  @ApiOkResponse({ description: 'Published packs, each with its stickers.' })
  @ApiUnauthorizedResponse({ description: 'Not signed in.' })
  @ApiForbiddenResponse({ description: 'Not an active member.' })
  list(): Promise<StickerPackResponse[]> {
    return this.stickers.listPublishedPacks();
  }
}
