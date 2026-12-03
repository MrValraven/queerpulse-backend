import {
  Controller,
  Get,
  Header,
  NotFoundException,
  Param,
  UseGuards,
} from '@nestjs/common';
import { Throttle, seconds } from '@nestjs/throttler';
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { CardVerificationService } from './card-verification.service';

/**
 * The public card verification endpoint. Deliberately unauthenticated: the
 * point of a membership card is that a stranger at a door can check it
 * without holding a QueerPulse account.
 *
 * `ThrottlerGuard` is already bound globally as `APP_GUARD` (see
 * `app.module.ts`'s `HttpThrottlerGuard`), so no per-controller
 * `@UseGuards` is needed here, only a tighter-than-default `@Throttle`. That
 * guard keys signed-in requests by member and anonymous ones by client IP, so
 * a stranger checking a card at the door is counted per IP.
 * This is throttled harder than the platform default (120/60s), because an
 * unauthenticated endpoint that resolves a token to a person's name is
 * exactly the surface a scraper would target.
 *
 * `OptionalJwtAuthGuard` reads the session when the scanner has one, so a
 * signed-in active member (or platform staff) also gets the holder's photo
 * URL, a member-only image. A signed-out scanner gets the name and the
 * status with `holderPhotoUrl: null`.
 *
 * The answer depends on who scans (the photo URL is there for a member
 * only), so `Cache-Control: private, no-store` keeps every cache, the
 * browser's own included, from holding it.
 */
@Controller('cards/verify')
export class CardVerificationController {
  constructor(private readonly verification: CardVerificationService) {}

  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @Throttle({ default: { limit: 20, ttl: seconds(60) } })
  @Header('Cache-Control', 'private, no-store')
  @Get(':token')
  async verify(
    @Param('token') token: string,
    @CurrentUser() user: CurrentUserData | undefined,
  ) {
    const result = await this.verification.verify(token, user ?? null);
    // A single 404 for every failure. Never distinguish "bad signature" from
    // "expired" from "no such card".
    if (!result) throw new NotFoundException('Card could not be verified');
    return result;
  }
}
