import { ArrayNotEmpty, IsArray, IsUUID } from 'class-validator';

// `orderedIds` must be EXACTLY the current set of ids, validated inside
// `MarketingMessagesService` (it needs a DB read).
export class ReorderMarketingMessagesDto {
  @IsArray()
  @ArrayNotEmpty()
  @IsUUID('4', { each: true })
  orderedIds!: string[];
}
