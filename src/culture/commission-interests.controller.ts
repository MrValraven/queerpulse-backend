import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { Throttle, seconds } from '@nestjs/throttler';
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { Feature } from '../common/feature.decorator';
import { CommissionInterestsService } from './commission-interests.service';
import {
  COMMISSION_INTEREST_THROTTLE_LIMIT,
  COMMISSION_INTEREST_THROTTLE_TTL_SECONDS,
} from './culture.constants';
import { CreateCommissionInterestDto } from './dto/create-commission-interest.dto';
import {
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

// The Culture page (`CulturePage.tsx`) is almost entirely curated editorial
// content (book/film/music club picks, the art showcase gallery, community
// radio) with no server-backed listing of its own. The one genuine piece of
// member-submitted data on the page is expressing interest in a Commission
// Board project (`CommissionInterestModal.tsx`) — this controller is that,
// and only that.
@Feature('culture')
@ApiTags('Culture')
@ApiCookieAuth('access_token')
@ApiUnauthorizedResponse({
  description: 'Requires an authenticated, active member session.',
})
@Controller('commissions')
@UseGuards(ActiveMemberGuard)
export class CommissionInterestsController {
  constructor(
    private readonly commissionInterestsService: CommissionInterestsService,
  ) {}

  @Post('interest')
  // ENG-727: see `COMMISSION_INTEREST_THROTTLE_LIMIT` for the number.
  @Throttle({
    default: {
      limit: COMMISSION_INTEREST_THROTTLE_LIMIT,
      ttl: seconds(COMMISSION_INTEREST_THROTTLE_TTL_SECONDS),
    },
  })
  @ApiOperation({ summary: 'Express interest in a commission board project.' })
  @ApiCreatedResponse({ description: 'The recorded commission interest.' })
  @ApiConflictResponse({
    description:
      'COMMISSION_INTEREST_ALREADY_PENDING when the member already expressed interest in this commission.',
  })
  create(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: CreateCommissionInterestDto,
  ) {
    return this.commissionInterestsService.create(user.userId, dto);
  }
}
