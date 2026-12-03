import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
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
import { Roles } from '../auth/decorators/roles.decorator';
import { StaffRoles } from '../auth/decorators/staff-roles.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { RolesOrStaffGuard } from '../auth/guards/roles-or-staff.guard';
import { UserRole } from '../users/entities/user.entity';
import { CreateMarketingMessageDto } from './dto/create-marketing-message.dto';
import { ReorderMarketingMessagesDto } from './dto/reorder-marketing-messages.dto';
import { UpdateMarketingMessageDto } from './dto/update-marketing-message.dto';
import { MarketingMessageDTO } from './marketing-message-response';
import { MarketingMessagesService } from './marketing-messages.service';

/**
 * Admin CRUD + reorder over the marketing-message library (outreach copy with
 * an English and a Portuguese text).
 *
 * Deliberately NOT `@LockdownExempt()`: nothing here can lift a lockdown, so
 * this surface goes dark with everything else. Same access as
 * `AdminPressKitController`.
 */
@UseGuards(ActiveMemberGuard, RolesOrStaffGuard)
@Roles(UserRole.Admin)
@StaffRoles('editorial', 'cultural_producer')
@ApiTags('Admin - Marketing messages')
@ApiCookieAuth('access_token')
@ApiUnauthorizedResponse({ description: 'Not authenticated.' })
@ApiForbiddenResponse({
  description:
    'Requires the admin role, or the `editorial` or `cultural_producer` staff role.',
})
@Controller('admin/marketing-messages')
export class AdminMarketingMessagesController {
  constructor(private readonly marketingMessages: MarketingMessagesService) {}

  @ApiOperation({ summary: 'List every marketing message, in position order.' })
  @ApiOkResponse({ description: 'The marketing messages.' })
  @Get()
  list(): Promise<MarketingMessageDTO[]> {
    return this.marketingMessages.list();
  }

  @ApiOperation({
    summary: 'Create a marketing message, appended at the end of the list.',
  })
  @ApiOkResponse({ description: 'The created marketing message.' })
  @ApiBadRequestResponse({
    description:
      'A reason-coded refusal: missing or too long title, too long note, a text over the limit, or no text in either language.',
  })
  @Post()
  create(
    @CurrentUser() currentUser: CurrentUserData,
    @Body() dto: CreateMarketingMessageDto,
  ): Promise<MarketingMessageDTO> {
    return this.marketingMessages.create(currentUser.userId, dto);
  }

  // Declared before ':id' so 'reorder' is not captured as an id param.
  @ApiOperation({ summary: 'Rewrite the position of every marketing message.' })
  @ApiOkResponse({ description: 'The marketing messages in their new order.' })
  @ApiBadRequestResponse({
    description:
      'marketing_message_order_mismatch: orderedIds is not exactly the current set of ids.',
  })
  @Patch('reorder')
  reorder(
    @Body() dto: ReorderMarketingMessagesDto,
  ): Promise<MarketingMessageDTO[]> {
    return this.marketingMessages.reorder(dto);
  }

  @ApiOperation({ summary: "Update a marketing message's fields." })
  @ApiOkResponse({ description: 'The updated marketing message.' })
  @ApiBadRequestResponse({ description: 'A reason-coded refusal.' })
  @ApiNotFoundResponse({ description: 'marketing_message_not_found.' })
  @Patch(':id')
  update(
    @CurrentUser() currentUser: CurrentUserData,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateMarketingMessageDto,
  ): Promise<MarketingMessageDTO> {
    return this.marketingMessages.update(id, currentUser.userId, dto);
  }

  @ApiOperation({ summary: 'Delete a marketing message.' })
  @ApiNoContentResponse({ description: 'The marketing message was deleted.' })
  @ApiNotFoundResponse({ description: 'marketing_message_not_found.' })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete(':id')
  remove(@Param('id', ParseUUIDPipe) id: string): Promise<void> {
    return this.marketingMessages.remove(id);
  }
}
