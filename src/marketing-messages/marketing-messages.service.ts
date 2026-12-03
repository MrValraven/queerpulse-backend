import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { CreateMarketingMessageDto } from './dto/create-marketing-message.dto';
import { ReorderMarketingMessagesDto } from './dto/reorder-marketing-messages.dto';
import { UpdateMarketingMessageDto } from './dto/update-marketing-message.dto';
import { MarketingMessage } from './entities/marketing-message.entity';
import { marketingMessageError } from './marketing-message-errors';
import {
  MarketingMessageDTO,
  toMarketingMessageDTO,
} from './marketing-message-response';

const TITLE_MAX_LENGTH = 120;
const USAGE_NOTE_MAX_LENGTH = 200;
const BODY_MAX_LENGTH = 10000;

/** Any subset of the editable fields; `undefined` means "leave as is". */
type MarketingMessagePatch = Pick<
  UpdateMarketingMessageDto,
  'title' | 'usageNote' | 'bodyEn' | 'bodyPt'
>;

/** The editable fields after normalisation and validation. */
interface NormalizedMarketingMessageFields {
  title: string;
  usageNote: string | null;
  bodyEn: string | null;
  bodyPt: string | null;
}

/**
 * Admin CRUD + reorder over the marketing-message library. Every refusal is a
 * reason-coded `marketingMessageError`; the admin page maps each code to its
 * own EN and PT line.
 */
@Injectable()
export class MarketingMessagesService {
  constructor(
    @InjectRepository(MarketingMessage)
    private readonly messages: Repository<MarketingMessage>,
    private readonly dataSource: DataSource,
  ) {}

  async list(): Promise<MarketingMessageDTO[]> {
    const rows = await this.messages.find({
      order: { position: 'ASC', createdAt: 'ASC' },
    });
    return rows.map(toMarketingMessageDTO);
  }

  async create(
    actorId: string,
    dto: CreateMarketingMessageDto,
  ): Promise<MarketingMessageDTO> {
    const fields = this.normalizeAndValidate(null, dto);
    const saved = await this.dataSource.transaction(async (manager) => {
      // Lock the existing rows before reading MAX(position) so two concurrent
      // creates cannot read the same max. Mirrors `PressKitService`.
      await manager
        .createQueryBuilder(MarketingMessage, 'message')
        .setLock('pessimistic_write')
        .getMany();
      const maxRow = await manager
        .createQueryBuilder(MarketingMessage, 'message')
        .select('MAX(message.position)', 'maxPosition')
        .getRawOne<{ maxPosition: string | null }>();
      const nextPosition =
        maxRow?.maxPosition != null ? Number(maxRow.maxPosition) + 1 : 0;
      const row = manager.create(MarketingMessage, {
        ...fields,
        position: nextPosition,
        createdBy: actorId,
        updatedBy: actorId,
      });
      return manager.save(row);
    });
    return toMarketingMessageDTO(saved);
  }

  async update(
    id: string,
    actorId: string,
    dto: UpdateMarketingMessageDto,
  ): Promise<MarketingMessageDTO> {
    const current = await this.findOrThrow(id);
    const fields = this.normalizeAndValidate(current, dto);
    Object.assign(current, fields, { updatedBy: actorId });
    const saved = await this.messages.save(current);
    return toMarketingMessageDTO(saved);
  }

  async remove(id: string): Promise<void> {
    const result = await this.messages.delete({ id });
    if (!result.affected) {
      throw marketingMessageError('marketing_message_not_found');
    }
  }

  /**
   * Rewrites every row's `position` to its index within `orderedIds`, inside
   * one transaction under a table lock. `orderedIds` must be EXACTLY the
   * current set of ids, anything missing, extra or repeated is refused.
   */
  async reorder(
    dto: ReorderMarketingMessagesDto,
  ): Promise<MarketingMessageDTO[]> {
    const reorderedRows = await this.dataSource.transaction(async (manager) => {
      const existingRows = await manager
        .createQueryBuilder(MarketingMessage, 'message')
        .setLock('pessimistic_write')
        .getMany();
      const existingRowsById = new Map(
        existingRows.map((row) => [row.id, row]),
      );
      const orderedIdsSet = new Set(dto.orderedIds);
      const isExactSameSet =
        orderedIdsSet.size === dto.orderedIds.length &&
        orderedIdsSet.size === existingRows.length &&
        dto.orderedIds.every((id) => existingRowsById.has(id));
      if (!isExactSameSet) {
        throw marketingMessageError('marketing_message_order_mismatch');
      }
      const rowsInNewOrder: MarketingMessage[] = [];
      for (const [index, id] of dto.orderedIds.entries()) {
        const row = existingRowsById.get(id);
        // Unreachable given the exact-set check, keeps the type honest.
        if (!row) continue;
        row.position = index;
        rowsInNewOrder.push(row);
      }
      return manager.save(rowsInNewOrder);
    });
    return reorderedRows
      .sort((first, second) => first.position - second.position)
      .map(toMarketingMessageDTO);
  }

  // ---- Helpers ------------------------------------------------------------

  private async findOrThrow(id: string): Promise<MarketingMessage> {
    const row = await this.messages.findOneBy({ id });
    if (!row) {
      throw marketingMessageError('marketing_message_not_found');
    }
    return row;
  }

  /**
   * Applies `patch` over `current` (or over nothing on create) and returns the
   * normalised fields. Title and usage note are trimmed, an empty usage note
   * becomes null, a body whose trim is empty becomes null and any other body
   * only loses leading and trailing whitespace (inner line breaks and emoji
   * stay untouched). Throws the named code for the first limit broken, and
   * `marketing_message_text_required` when neither language ends up filled.
   */
  private normalizeAndValidate(
    current: MarketingMessage | null,
    patch: MarketingMessagePatch,
  ): NormalizedMarketingMessageFields {
    const title =
      patch.title === undefined
        ? (current?.title ?? '')
        : (patch.title ?? '').trim();
    if (title.length === 0) {
      throw marketingMessageError('marketing_message_title_required');
    }
    if (title.length > TITLE_MAX_LENGTH) {
      throw marketingMessageError('marketing_message_title_too_long');
    }

    const usageNote =
      patch.usageNote === undefined
        ? (current?.usageNote ?? null)
        : this.trimToNull(patch.usageNote);
    if (usageNote !== null && usageNote.length > USAGE_NOTE_MAX_LENGTH) {
      throw marketingMessageError('marketing_message_note_too_long');
    }

    const bodyEn = this.normalizeBody(
      patch.bodyEn,
      current?.bodyEn ?? null,
      'bodyEn',
    );
    const bodyPt = this.normalizeBody(
      patch.bodyPt,
      current?.bodyPt ?? null,
      'bodyPt',
    );
    if (bodyEn === null && bodyPt === null) {
      throw marketingMessageError('marketing_message_text_required');
    }

    return { title, usageNote, bodyEn, bodyPt };
  }

  private normalizeBody(
    patchValue: string | null | undefined,
    currentValue: string | null,
    field: 'bodyEn' | 'bodyPt',
  ): string | null {
    if (patchValue === undefined) {
      return currentValue;
    }
    const body = this.trimToNull(patchValue);
    if (body !== null && body.length > BODY_MAX_LENGTH) {
      throw marketingMessageError('marketing_message_text_too_long', { field });
    }
    return body;
  }

  private trimToNull(value: string | null): string | null {
    const trimmed = (value ?? '').trim();
    return trimmed.length === 0 ? null : trimmed;
  }
}
