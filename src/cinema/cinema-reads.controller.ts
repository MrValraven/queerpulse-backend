import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiForbiddenResponse,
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
import { CinemaAccessGuard } from './cinema-access.guard';
import { CinemaCollectionsReadService } from './cinema-collections-read.service';
import { CinemaHomeService } from './cinema-home.service';
import { CinemaPeopleService } from './cinema-people.service';
import type {
  CinemaCollection,
  CinemaCollectionCard,
  CinemaCurator,
  CinemaFilmmaker,
  CinemaHome,
  CinemaMadeHere,
  CinemaOpenCall,
} from './cinema-response';

/**
 * Cinema member reads for the hub, Made here, collections, open calls and the
 * filmmaker and curator pages (contract 4.2). Every route needs a Cinema
 * grant. These routes are skipped by the request log and the HTTP metrics.
 */
@Feature('cinema')
@ApiTags('Cinema')
@ApiCookieAuth()
@ApiUnauthorizedResponse({ description: 'Not authenticated.' })
@ApiForbiddenResponse({ description: '`cinema_access_required`.' })
@Controller('cinema')
@UseGuards(ActiveMemberGuard, CinemaAccessGuard)
export class CinemaReadsController {
  constructor(
    private readonly home: CinemaHomeService,
    private readonly collections: CinemaCollectionsReadService,
    private readonly people: CinemaPeopleService,
  ) {}

  @Get('home')
  @ApiOperation({ summary: 'The Cinema hub.' })
  @ApiOkResponse({ description: '`CinemaHome`.' })
  getHome(@CurrentUser() user: CurrentUserData): Promise<CinemaHome> {
    return this.home.getHome(user.userId);
  }

  @Get('made-here')
  @ApiOperation({ summary: 'Shorts shelves, makers and continue watching.' })
  @ApiOkResponse({ description: '`CinemaMadeHere`.' })
  getMadeHere(@CurrentUser() user: CurrentUserData): Promise<CinemaMadeHere> {
    return this.home.getMadeHere(user.userId);
  }

  @Get('collections')
  @ApiOperation({ summary: 'Published collections by position.' })
  @ApiOkResponse({ description: '`CinemaCollectionCard[]`.' })
  listCollections(
    @CurrentUser() user: CurrentUserData,
  ): Promise<CinemaCollectionCard[]> {
    return this.collections.listCollections(user.userId);
  }

  @Get('collections/:slug')
  @ApiOperation({ summary: 'One published collection with its entries.' })
  @ApiOkResponse({ description: '`CinemaCollection`.' })
  @ApiNotFoundResponse({ description: '`cinema_collection_not_found`.' })
  getCollection(
    @CurrentUser() user: CurrentUserData,
    @Param('slug') slug: string,
  ): Promise<CinemaCollection> {
    return this.collections.getCollection(user.userId, slug);
  }

  @Get('filmmakers/:handle')
  @ApiOperation({ summary: 'A filmmaker page with its filmography.' })
  @ApiOkResponse({ description: '`CinemaFilmmaker`.' })
  @ApiNotFoundResponse({ description: '`cinema_filmmaker_not_found`.' })
  getFilmmaker(
    @CurrentUser() user: CurrentUserData,
    @Param('handle') handle: string,
  ): Promise<CinemaFilmmaker> {
    return this.people.getFilmmaker(user.userId, handle);
  }

  @Get('curators/:handle')
  @ApiOperation({ summary: 'A curator page with collections and picks.' })
  @ApiOkResponse({ description: '`CinemaCurator`.' })
  @ApiNotFoundResponse({ description: '`cinema_curator_not_found`.' })
  getCurator(
    @CurrentUser() user: CurrentUserData,
    @Param('handle') handle: string,
  ): Promise<CinemaCurator> {
    return this.people.getCurator(user.userId, handle);
  }

  @Get('open-calls')
  @ApiOperation({
    summary: 'Published open calls, open first by deadline, then closed.',
  })
  @ApiOkResponse({ description: '`CinemaOpenCall[]`.' })
  listOpenCalls(): Promise<CinemaOpenCall[]> {
    return this.collections.listOpenCalls();
  }

  @Get('open-calls/:slug')
  @ApiOperation({ summary: 'One published open call.' })
  @ApiOkResponse({ description: '`CinemaOpenCall`.' })
  @ApiNotFoundResponse({ description: '`cinema_open_call_not_found`.' })
  getOpenCall(@Param('slug') slug: string): Promise<CinemaOpenCall> {
    return this.collections.getOpenCall(slug);
  }
}
