import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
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
import { CinemaAccessGuard } from './cinema-access.guard';
import { CinemaPersonaFilmsService } from './cinema-persona-films.service';
import type { CinemaPersonaFilms } from './cinema-response';

/**
 * The films a persona carries, for a viewer with a Cinema grant. A persona the
 * viewer cannot read, or that has no films they may see, answers an empty list.
 */
@Feature('cinema')
@ApiTags('Cinema')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'Not authenticated.' })
@ApiForbiddenResponse({ description: '`cinema_access_required`.' })
@Controller('cinema/personas')
@UseGuards(ActiveMemberGuard, CinemaAccessGuard)
export class CinemaPersonaFilmsController {
  constructor(private readonly personaFilms: CinemaPersonaFilmsService) {}

  @Get(':subprofileId/films')
  @ApiOperation({ summary: 'The films a persona carries, for the viewer.' })
  @ApiOkResponse({ description: '`CinemaPersonaFilms`.' })
  @ApiBadRequestResponse({ description: 'The persona id is not a UUID.' })
  list(
    @CurrentUser() user: CurrentUserData,
    @Param('subprofileId', ParseUUIDPipe) subprofileId: string,
  ): Promise<CinemaPersonaFilms> {
    return this.personaFilms.listForPersona(user, subprofileId);
  }
}
