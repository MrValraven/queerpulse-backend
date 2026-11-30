import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Put,
  UseGuards,
} from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { Feature } from '../common/feature.decorator';
import {
  CinemaCreditsService,
  type CinemaMyCredit,
} from './cinema-credits.service';
import { SetCinemaIdentityTagsDto } from './dto/cinema-credit-owner.dto';

// No `CinemaAccessGuard` here on purpose (contract 4.4): the owners of a
// credited persona answer a credit whether or not they hold a Cinema grant.
@Feature('cinema')
@ApiTags('Cinema')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'Not authenticated.' })
@Controller('cinema/credits')
@UseGuards(ActiveMemberGuard)
export class CinemaCreditsController {
  constructor(private readonly credits: CinemaCreditsService) {}

  @Get('mine')
  @ApiOperation({
    summary: 'Credits on the personas the caller owns or co-owns.',
  })
  @ApiOkResponse({ description: '`CinemaMyCredit[]`.' })
  listMine(@CurrentUser() user: CurrentUserData): Promise<CinemaMyCredit[]> {
    return this.credits.listMine(user.userId);
  }

  @Put(':id/identity-tags')
  @ApiOperation({
    summary:
      'Declares the identity tags of a credit on a persona the caller runs.',
  })
  @ApiOkResponse({ description: '`CinemaMyCredit`.' })
  @ApiNotFoundResponse({ description: '`cinema_credit_not_found`.' })
  @ApiForbiddenResponse({ description: '`cinema_not_credit_owner`.' })
  setIdentityTags(
    @CurrentUser() user: CurrentUserData,
    @Param('id') creditId: string,
    @Body() body: SetCinemaIdentityTagsDto,
  ): Promise<CinemaMyCredit> {
    return this.credits.setIdentityTags(user.userId, creditId, body);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Removes the caller persona from a film credit.' })
  @ApiNoContentResponse({ description: 'The credit is gone.' })
  @ApiNotFoundResponse({ description: '`cinema_credit_not_found`.' })
  @ApiForbiddenResponse({ description: '`cinema_not_credit_owner`.' })
  removeMine(
    @CurrentUser() user: CurrentUserData,
    @Param('id') creditId: string,
  ): Promise<void> {
    return this.credits.removeMine(user.userId, creditId);
  }
}
