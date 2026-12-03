import { PartialType } from '@nestjs/mapped-types';
import { CreateMarketingMessageDto } from './create-marketing-message.dto';

// Any subset of the create fields. `position` is NOT here: order changes only
// through the reorder endpoint.
export class UpdateMarketingMessageDto extends PartialType(
  CreateMarketingMessageDto,
) {}
