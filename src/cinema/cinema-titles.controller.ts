import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Put,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadGatewayResponse,
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import {
  CurrentUser,
  CurrentUserData,
} from '../auth/decorators/current-user.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { Feature } from '../common/feature.decorator';
import type { Paginated } from '../common/pagination';
import { CinemaAccessGuard } from './cinema-access.guard';
import { CinemaBrowseService } from './cinema-browse.service';
import { CinemaPlaybackService } from './cinema-playback.service';
import type {
  CinemaBrowseFacets,
  CinemaPlaybackSession,
  CinemaProgressResult,
  CinemaTitleCard,
  CinemaTitleDetail,
} from './cinema-response';
import { CinemaTitleDetailService } from './cinema-title-detail.service';
import {
  CinemaBrowseQuery,
  CinemaFacetsQuery,
} from './dto/cinema-browse.query';
import { ReportProgressDto } from './dto/report-progress.dto';

const TITLE_NOT_FOUND =
  '`cinema_title_not_found`: the film is missing, unpublished, still processing or taken down.';

/** Member film routes (contract 4.2). Granted: an active member holding a
 *  Cinema grant. */
@Feature('cinema')
@ApiTags('Cinema')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'Not authenticated.' })
@ApiForbiddenResponse({
  description: '`cinema_access_required`: the caller holds no Cinema grant.',
})
@Controller('cinema')
@UseGuards(ActiveMemberGuard, CinemaAccessGuard)
export class CinemaTitlesController {
  constructor(
    private readonly browse: CinemaBrowseService,
    private readonly detail: CinemaTitleDetailService,
    private readonly playback: CinemaPlaybackService,
  ) {}

  @Get('titles')
  @ApiOperation({
    summary:
      'Browse visible films. Arrays are repeated keys; OR within a parameter, AND across parameters.',
  })
  @ApiOkResponse({
    description:
      '`Paginated<CinemaTitleCard>`, 24 per page by default (max 48), sorted `curated` by default.',
  })
  @ApiBadRequestResponse({
    description:
      'Field errors for an unknown kind, format, madeBy, mood or sort, a malformed country or caption code, a search over 80 characters, or a page out of range.',
  })
  listTitles(
    @CurrentUser() user: CurrentUserData,
    @Query() query: CinemaBrowseQuery,
  ): Promise<Paginated<CinemaTitleCard>> {
    return this.browse.listTitles(user.userId, query);
  }

  @Get('facets')
  @ApiOperation({
    summary:
      'Filter counts over visible films of a kind, or every visible film.',
  })
  @ApiOkResponse({
    description:
      '`CinemaBrowseFacets`, zero counts left out, each list by count desc then value asc.',
  })
  @ApiBadRequestResponse({ description: 'Field error for an unknown kind.' })
  getFacets(
    @CurrentUser() user: CurrentUserData,
    @Query() query: CinemaFacetsQuery,
  ): Promise<CinemaBrowseFacets> {
    return this.browse.getFacets(user.userId, query.kind);
  }

  @Get('titles/by-slug/:slug')
  @ApiOperation({ summary: 'The film page of a visible film.' })
  @ApiOkResponse({
    description:
      '`CinemaTitleDetail` with credits, content notes, ready caption tracks, collections and related films.',
  })
  @ApiNotFoundResponse({ description: TITLE_NOT_FOUND })
  getBySlug(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
  ): Promise<CinemaTitleDetail> {
    return this.detail.getBySlug(user.userId, slug);
  }

  @Get('titles/:id')
  @ApiOperation({ summary: 'The card of a visible film, by id.' })
  @ApiOkResponse({ description: '`CinemaTitleCard`.' })
  @ApiBadRequestResponse({ description: 'Malformed film id.' })
  @ApiNotFoundResponse({ description: TITLE_NOT_FOUND })
  getCard(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<CinemaTitleCard> {
    return this.detail.getCardById(user.userId, id);
  }

  // The session embeds short-lived signed URLs, so it is never cacheable.
  @Post('titles/:id/playback')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Start a playback session: signed Mux URLs, the resume position and ready caption tracks.',
  })
  @ApiOkResponse({
    description: '`CinemaPlaybackSession` with isPreview false.',
  })
  @ApiBadRequestResponse({ description: 'Malformed film id.' })
  @ApiNotFoundResponse({ description: TITLE_NOT_FOUND })
  @ApiConflictResponse({
    description:
      '`cinema_title_no_playable_asset`: the film has no playable video yet.',
  })
  @ApiBadGatewayResponse({
    description: '`cinema_mux_unavailable`: signing the playback URLs failed.',
  })
  createPlaybackSession(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<CinemaPlaybackSession> {
    return this.playback.createMemberSession(user.userId, id);
  }

  @Put('titles/:id/progress')
  @ApiOperation({ summary: 'Save the watch position of a visible film.' })
  @ApiOkResponse({
    description:
      '`CinemaProgressResult`: the saved position and whether this report counted a view.',
  })
  @ApiBadRequestResponse({
    description: 'Malformed film id, or a position outside 0 to 1000000.',
  })
  @ApiNotFoundResponse({ description: TITLE_NOT_FOUND })
  @ApiUnprocessableEntityResponse({
    description:
      '`cinema_progress_beyond_duration`: the position is past the end of the film.',
  })
  reportProgress(
    @CurrentUser() user: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: ReportProgressDto,
  ): Promise<CinemaProgressResult> {
    return this.playback.reportProgress(user.userId, id, body.positionSeconds);
  }
}
