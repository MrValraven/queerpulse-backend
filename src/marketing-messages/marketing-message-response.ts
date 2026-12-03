import { MarketingMessage } from './entities/marketing-message.entity';

export interface MarketingMessageDTO {
  id: string;
  title: string;
  usageNote: string | null;
  bodyEn: string | null;
  bodyPt: string | null;
  position: number;
  /** ISO-8601 timestamp. */
  updatedAt: string;
}

// Hand-mapped: no global serializer, never spread an entity.
export function toMarketingMessageDTO(
  row: MarketingMessage,
): MarketingMessageDTO {
  return {
    id: row.id,
    title: row.title,
    usageNote: row.usageNote,
    bodyEn: row.bodyEn,
    bodyPt: row.bodyPt,
    position: row.position,
    updatedAt: row.updatedAt.toISOString(),
  };
}
