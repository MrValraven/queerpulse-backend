import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle, seconds } from '@nestjs/throttler';
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { NotRestrictedGuard } from '../auth/guards/not-restricted.guard';
import { Feature } from '../common/feature.decorator';
import { BrowseLandlordsQuery } from './dto/browse-landlords.query';
import { CreateIntroRequestDto } from './dto/create-intro-request.dto';
import { CreateLandlordDto } from './dto/create-landlord.dto';
import { CreateRecommendationDto } from './dto/create-recommendation.dto';
import {
  LANDLORD_INTRO_THROTTLE_LIMIT,
  LANDLORD_INTRO_THROTTLE_TTL_SECONDS,
  LANDLORD_SUGGESTION_THROTTLE_LIMIT,
  LANDLORD_SUGGESTION_THROTTLE_TTL_SECONDS,
} from './landlords.constants';
import { LandlordsService } from './landlords.service';
import {
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

/**
 * Member-facing community landlord directory. Browse/detail are member-only
 * over LIVE entries; `POST /` suggests an entry (→ review). No route collision:
 * `GET /:slug` is 1-segment; the `POST /:slug/*` routes differ by verb + depth.
 */
@Feature('landlords')
@ApiTags('Landlords')
@ApiCookieAuth()
@Controller('landlords')
@UseGuards(ActiveMemberGuard)
export class LandlordsController {
  constructor(private readonly service: LandlordsService) {}

  @Get()
  @ApiOperation({ summary: 'Browse the live community landlord directory' })
  @ApiOkResponse({ description: 'Matching live landlord cards.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  browse(@Query() query: BrowseLandlordsQuery) {
    return this.service.browse(query);
  }

  @Get(':slug')
  @ApiOperation({ summary: 'Get a live landlord by slug' })
  @ApiOkResponse({ description: 'The landlord detail.' })
  @ApiNotFoundResponse({ description: 'No live landlord with that slug.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  detail(@Param('slug') slug: string) {
    return this.service.detail(slug);
  }

  @Post()
  @UseGuards(NotRestrictedGuard)
  // ENG-720: see `LANDLORD_SUGGESTION_THROTTLE_LIMIT` for the number.
  @Throttle({
    default: {
      limit: LANDLORD_SUGGESTION_THROTTLE_LIMIT,
      ttl: seconds(LANDLORD_SUGGESTION_THROTTLE_TTL_SECONDS),
    },
  })
  @ApiOperation({ summary: 'Suggest a landlord directory entry for review' })
  @ApiCreatedResponse({ description: 'The suggested landlord entry.' })
  @ApiConflictResponse({
    description:
      'LANDLORD_SUGGESTION_ALREADY_PENDING when the member already suggested a landlord of that name and it is still in review, or a unique landlord slug could not be allocated.',
  })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  suggest(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: CreateLandlordDto,
  ) {
    return this.service.suggest(user.userId, dto);
  }

  @Post(':slug/recommendations')
  @UseGuards(NotRestrictedGuard)
  @ApiOperation({
    summary: 'Recommend a landlord (creates or updates your rating)',
  })
  @ApiCreatedResponse({ description: 'The saved recommendation.' })
  @ApiNotFoundResponse({ description: 'No live landlord with that slug.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  recommend(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Body() dto: CreateRecommendationDto,
  ) {
    return this.service.recommend(slug, user.userId, dto);
  }

  // BE-HSG-18: the author can take their own recommendation down. Until this
  // route existed, removal lived only on the admin controller, so a member who
  // regretted publicly rating a named real person had to find a moderator.
  @Delete(':slug/recommendations/mine')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Withdraw your own recommendation of a landlord' })
  @ApiNoContentResponse({
    description: 'Withdrawn (or there was nothing to withdraw).',
  })
  @ApiNotFoundResponse({ description: 'No live landlord with that slug.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  removeMyRecommendation(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
  ) {
    return this.service.removeMyRecommendation(slug, user.userId);
  }

  @Post(':slug/intro-requests')
  @UseGuards(NotRestrictedGuard)
  // ENG-720: see `LANDLORD_INTRO_THROTTLE_LIMIT` for the number.
  @Throttle({
    default: {
      limit: LANDLORD_INTRO_THROTTLE_LIMIT,
      ttl: seconds(LANDLORD_INTRO_THROTTLE_TTL_SECONDS),
    },
  })
  @ApiOperation({ summary: 'Request an introduction to a landlord' })
  @ApiCreatedResponse({
    description: 'The created intro request id and status.',
  })
  @ApiConflictResponse({
    description:
      'LANDLORD_INTRO_ALREADY_PENDING when the member already has a pending intro request to this landlord.',
  })
  @ApiNotFoundResponse({ description: 'No live landlord with that slug.' })
  @ApiUnauthorizedResponse({
    description: 'Not an authenticated active member.',
  })
  introRequest(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
    @Body() dto: CreateIntroRequestDto,
  ) {
    return this.service.createIntroRequest(slug, user.userId, dto);
  }
}
