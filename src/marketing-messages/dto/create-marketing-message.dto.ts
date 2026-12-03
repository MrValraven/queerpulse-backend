import { IsOptional, IsString } from 'class-validator';

// Length and emptiness refusals are NOT decorated here: they come from
// `MarketingMessagesService` so each carries its own named `code`. The global
// pipe is whitelist + forbidNonWhitelisted, so every accepted field is
// declared. `@IsOptional()` lets `null` through for the clearable fields.
// `title` is optional at this layer only so a missing title reaches the
// service and is refused as `marketing_message_title_required`.
export class CreateMarketingMessageDto {
  @IsOptional()
  @IsString()
  title?: string;

  @IsOptional()
  @IsString()
  usageNote?: string | null;

  @IsOptional()
  @IsString()
  bodyEn?: string | null;

  @IsOptional()
  @IsString()
  bodyPt?: string | null;
}
