import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { Throttle, seconds } from '@nestjs/throttler';
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { Feature } from '../common/feature.decorator';
import { ChangemakerNominationsService } from './changemaker-nominations.service';
import {
  CHANGEMAKER_NOMINATION_THROTTLE_LIMIT,
  CHANGEMAKER_NOMINATION_THROTTLE_TTL_SECONDS,
} from './changemakers.constants';
import { CreateChangemakerNominationDto } from './dto/create-changemaker-nomination.dto';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

// The Change Makers page (`ChangemakersPage.tsx`) profiles curated change
// makers with no server-backed directory of its own. The one genuine piece
// of member-submitted data on the page is the "Nominate them" form — this
// controller is that, and only that.
@Feature('community')
@ApiTags('Changemakers')
@ApiCookieAuth()
@Controller('changemakers')
@UseGuards(ActiveMemberGuard)
export class ChangemakerNominationsController {
  constructor(
    private readonly changemakerNominationsService: ChangemakerNominationsService,
  ) {}

  @Post('nominations')
  // ENG-720: see `CHANGEMAKER_NOMINATION_THROTTLE_LIMIT` for the number.
  @Throttle({
    default: {
      limit: CHANGEMAKER_NOMINATION_THROTTLE_LIMIT,
      ttl: seconds(CHANGEMAKER_NOMINATION_THROTTLE_TTL_SECONDS),
    },
  })
  @ApiOperation({ summary: 'Nominate someone as a changemaker.' })
  @ApiCreatedResponse({
    description: 'The nomination was recorded; echoes the submitted nominee.',
  })
  @ApiBadRequestResponse({ description: 'The nomination payload is invalid.' })
  @ApiConflictResponse({
    description:
      'CHANGEMAKER_NOMINATION_ALREADY_PENDING when the member already has a pending nomination of this person.',
  })
  @ApiUnauthorizedResponse({ description: 'Not authenticated.' })
  create(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: CreateChangemakerNominationDto,
  ) {
    return this.changemakerNominationsService.create(user.userId, dto);
  }
}
