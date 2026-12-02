import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomBytes } from 'node:crypto';
import { Repository } from 'typeorm';
import { codedErrorBody } from '../common/coded-error';
import { SaveListingDraftDto } from './dto/save-listing-draft.dto';
import { ListingDraft } from './entities/listing-draft.entity';
import {
  ListingDraftDetailDTO,
  ListingDraftSummaryDTO,
  ListingDraftSummaryRow,
  toListingDraftDetailDTO,
  toListingDraftSummaryFromRow,
} from './listing-draft-response';
import {
  LISTING_DRAFTS_MAX_PER_MEMBER,
  LISTING_DRAFT_ERROR_CODE,
  LISTING_DRAFT_MAX_PAYLOAD_BYTES,
} from './listing-drafts.constants';

/**
 * The display name the summary needs, read in SQL with the same rule as
 * `readWizardState`: the wizard saves `{ draft, step }`, so the name is
 * `payload.draft.name`, and a payload whose `draft` is no object is read flat.
 */
const SUMMARY_NAME_SQL = `CASE WHEN jsonb_typeof("listingDraft"."payload" -> 'draft') = 'object'
  THEN "listingDraft"."payload" -> 'draft' -> 'name'
  ELSE "listingDraft"."payload" -> 'name' END`;
const SUMMARY_STEP_SQL = `"listingDraft"."payload" -> 'step'`;

@Injectable()
export class ListingDraftsService {
  constructor(
    @InjectRepository(ListingDraft)
    private readonly listingDrafts: Repository<ListingDraft>,
  ) {}

  /**
   * `GET /listing-drafts`: the caller's own drafts, newest-edited first. A
   * summary query (ENG-719): Postgres hands back the id, the edit time and
   * the two json values the row shows, so a list of drafts never loads every
   * full payload into memory.
   */
  async list(userId: string): Promise<ListingDraftSummaryDTO[]> {
    const rows = await this.listingDrafts
      .createQueryBuilder('listingDraft')
      .select('listingDraft.id', 'id')
      .addSelect('listingDraft.updatedAt', 'updatedAt')
      .addSelect(SUMMARY_NAME_SQL, 'wizardName')
      .addSelect(SUMMARY_STEP_SQL, 'wizardStep')
      .where('listingDraft.userId = :userId', { userId })
      .orderBy('listingDraft.updatedAt', 'DESC')
      .getRawMany<ListingDraftSummaryRow>();
    return rows.map(toListingDraftSummaryFromRow);
  }

  /**
   * `POST /listing-drafts` — autosave upsert.
   *
   * - No `id`, or an `id` that does not resolve to a draft OWNED by this user:
   *   a brand-new draft is created with a fresh server-generated id and resume
   *   token, and that new id is returned. The supplied id is never trusted as
   *   a primary key (a caller can't forge or resurrect another user's row, and
   *   a draft deleted on another device simply becomes a new one instead of a
   *   404 that would break autosave).
   * - `id` resolves to the caller's own draft: its payload is replaced in
   *   place (the resume token is deliberately kept stable so a resume link the
   *   member already carries for this draft keeps working).
   *
   * A NEW draft is refused with 409 `LISTING_DRAFT_LIMIT_REACHED` once the
   * member keeps `LISTING_DRAFTS_MAX_PER_MEMBER` (ENG-719). The count and the
   * insert run under a per-member advisory lock, so two tabs autosaving at
   * once cannot both slip past the cap. Saving over an existing draft is
   * never counted.
   */
  async save(
    userId: string,
    dto: SaveListingDraftDto,
  ): Promise<{ id: string }> {
    this.assertPayloadSize(dto.payload);

    const existing = dto.id
      ? await this.listingDrafts.findOne({
          where: { id: dto.id, userId },
        })
      : null;

    if (existing) {
      existing.payload = dto.payload;
      const updated = await this.listingDrafts.save(existing);
      return { id: updated.id };
    }

    const created = await this.listingDrafts.manager.transaction(
      async (manager) => {
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `listing_drafts_create:${userId}`,
        ]);
        const draftRepository = manager.getRepository(ListingDraft);
        const draftCount = await draftRepository.count({ where: { userId } });
        if (draftCount >= LISTING_DRAFTS_MAX_PER_MEMBER) {
          throw new ConflictException(
            codedErrorBody(
              LISTING_DRAFT_ERROR_CODE.LIMIT_REACHED,
              `You can keep up to ${LISTING_DRAFTS_MAX_PER_MEMBER} listing drafts. Delete one to start another.`,
              { maxDrafts: LISTING_DRAFTS_MAX_PER_MEMBER },
            ),
          );
        }
        return draftRepository.save(
          draftRepository.create({
            userId,
            payload: dto.payload,
            resumeToken: this.mintResumeToken(),
          }),
        );
      },
    );
    return { id: created.id };
  }

  /** `GET /listing-drafts/:id` — the caller's own draft, or 404. */
  async getById(userId: string, id: string): Promise<ListingDraftDetailDTO> {
    const draft = await this.loadOwnedOr404(userId, id);
    return toListingDraftDetailDTO(draft);
  }

  /** `DELETE /listing-drafts/:id`. */
  async remove(userId: string, id: string): Promise<void> {
    const draft = await this.loadOwnedOr404(userId, id);
    await this.listingDrafts.remove(draft);
  }

  /**
   * `GET /listing-drafts/resume/:token` — resolve a resume token to its draft
   * so the frontend's `?draft=<token>` route can load it. Owner-scoped: a
   * token that belongs to a different user 404s exactly like an unknown token,
   * so nothing leaks whether a foreign token exists.
   *
   * NOTHING DELIVERS THIS TOKEN. QueerPulse delivers no email, so the platform
   * never hands the resume link to anyone: it works only for a member who
   * carries the `?draft=<token>` URL across devices themselves. The drafts LIST
   * (`GET /listing-drafts`) is the cross-device path that needs no link at all.
   */
  async resolveByToken(
    userId: string,
    token: string,
  ): Promise<ListingDraftDetailDTO> {
    const draft = await this.listingDrafts.findOne({
      where: { resumeToken: token, userId },
    });
    if (!draft) {
      throw ListingDraftsService.notFoundError();
    }
    return toListingDraftDetailDTO(draft);
  }

  private mintResumeToken(): string {
    return randomBytes(32).toString('hex');
  }

  /** Rejected as a 400 with its code, never silently truncated, so the
   *  frontend surfaces the failure. */
  private assertPayloadSize(payload: Record<string, unknown>): void {
    const byteLength = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    if (byteLength > LISTING_DRAFT_MAX_PAYLOAD_BYTES) {
      throw new BadRequestException(
        codedErrorBody(
          LISTING_DRAFT_ERROR_CODE.PAYLOAD_TOO_LARGE,
          'Draft payload is too large.',
          { maxBytes: LISTING_DRAFT_MAX_PAYLOAD_BYTES },
        ),
      );
    }
  }

  private static notFoundError(): NotFoundException {
    return new NotFoundException(
      codedErrorBody(LISTING_DRAFT_ERROR_CODE.NOT_FOUND, 'Draft not found'),
    );
  }

  private async loadOwnedOr404(
    userId: string,
    id: string,
  ): Promise<ListingDraft> {
    const draft = await this.listingDrafts.findOne({
      where: { id, userId },
    });
    if (!draft) {
      throw ListingDraftsService.notFoundError();
    }
    return draft;
  }
}
