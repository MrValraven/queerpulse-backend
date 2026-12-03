import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { MagazineArticleComment } from './entities/magazine-article-comment.entity';
import { MagazineArticleVersion } from './entities/magazine-article-version.entity';
import { MagazineArticle } from './entities/magazine-article.entity';
import { MagazineAuthor } from './entities/magazine-author.entity';
import { MagazinePayment } from './entities/magazine-payment.entity';
import { MagazinePieceMessage } from './entities/magazine-piece-message.entity';
import { MagazinePiece } from './entities/magazine-piece.entity';
import { MagazinePitch } from './entities/magazine-pitch.entity';
import { MagazineReaderComment } from './entities/magazine-reader-comment.entity';
import { MagazineStorySubmission } from './entities/magazine-story-submission.entity';
import { MagazineWriterApplication } from './entities/magazine-writer-application.entity';

/**
 * `magazine`: the member's own writing for the magazine.
 *
 * This is the category the Art. 20 review called out by name: a member could
 * take their forum posts and their DMs, but not a single word of the magazine
 * work they wrote. So the BODY travels, in both representations the desk keeps
 * (the legacy `body` text and the block editor's `blocks`), because an export
 * that carries an article's title and word count but not its paragraphs is not
 * portability, it is a receipt.
 *
 * Three sources, merged with a `type` discriminator the way `buildPosts` merges
 * threads and replies:
 *
 *  - `article`     everything bylined to this member, DRAFTS INCLUDED. An
 *                  article points at `magazine_author` with no key to
 *                  `users`, so the member's author row is resolved first; a
 *                  member who never
 *                  wrote for the magazine has none and this is empty.
 *  - `submission`  writing they sent in through the open story-submission door,
 *                  whatever the desk decided about it.
 *  - `piece`       desk assignments where THEY are the writer. Rows where they
 *                  are only the editor are left out: that is commissioning
 *                  metadata about somebody else's piece.
 */
@ExportContributor({
  covers: [MagazineArticle, MagazineStorySubmission, MagazinePiece],
})
export class MagazineExportContributor implements DataExportContribution {
  readonly category = 'magazine';
  readonly archiveKey = 'magazine';

  constructor(
    @InjectRepository(MagazineAuthor)
    private readonly magazineAuthors: Repository<MagazineAuthor>,
    @InjectRepository(MagazineArticle)
    private readonly magazineArticles: Repository<MagazineArticle>,
    @InjectRepository(MagazineStorySubmission)
    private readonly storySubmissions: Repository<MagazineStorySubmission>,
    @InjectRepository(MagazinePiece)
    private readonly magazinePieces: Repository<MagazinePiece>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const author = await this.magazineAuthors.findOne({ where: { userId } });
    const [articles, submissions, pieces] = await Promise.all([
      author
        ? this.magazineArticles.find({
            where: { authorId: author.id },
            order: { createdAt: 'ASC' },
          })
        : Promise.resolve([]),
      this.storySubmissions.find({
        where: { userId },
        order: { createdAt: 'ASC' },
      }),
      this.magazinePieces.find({
        where: { writerId: userId },
        order: { createdAt: 'ASC' },
      }),
    ]);
    return [
      ...articles.map((article) => ({
        type: 'article' as const,
        id: article.id,
        slug: article.slug,
        title: article.title,
        dek: article.dek,
        standfirst: article.standfirst,
        kicker: article.kicker,
        section: article.section,
        locale: article.locale,
        tags: article.tags,
        contentNotes: article.contentNotes,
        readMinutes: article.readMinutes,
        // Both body representations travel. `blocks` is what the block editor
        // writes; `body` is the older plain-text field. Which one holds the
        // words depends on when the piece was written, so exporting only one
        // would silently lose a whole generation of articles.
        body: article.body,
        blocks: article.blocks,
        lifecycle: article.lifecycle,
        isPublished: article.publishedAt !== null,
        publishedAt: article.publishedAt
          ? article.publishedAt.toISOString()
          : null,
        issueId: article.issueId,
        createdAt: article.createdAt.toISOString(),
        updatedAt: article.updatedAt.toISOString(),
      })),
      ...submissions.map((submission) => ({
        type: 'submission' as const,
        id: submission.id,
        format: submission.format,
        workingTitle: submission.workingTitle,
        pitch: submission.pitch,
        deck: submission.deck,
        body: submission.body,
        status: submission.status,
        decision: submission.decision,
        decisionNote: submission.decisionNote,
        createdAt: submission.createdAt.toISOString(),
      })),
      ...pieces.map((piece) => ({
        type: 'piece' as const,
        id: piece.id,
        format: piece.format,
        title: piece.title,
        section: piece.section,
        kind: piece.kind,
        stage: piece.stage,
        byline: piece.byline,
        contentsBlurb: piece.contentsBlurb,
        wordTarget: piece.wordTarget,
        dueOn: piece.dueOn,
        issueId: piece.issueId,
        articleId: piece.articleId,
        // `writerId === editorId` is the desk's "I write this one", worth
        // surfacing so the member can tell a self-written piece from a
        // commission without holding the desk's rules in their head.
        isSelfCommissioned: piece.writerId === piece.editorId,
        createdAt: piece.createdAt.toISOString(),
        updatedAt: piece.updatedAt.toISOString(),
      })),
    ];
  }
}

/**
 * `magazine` -> `magazineContributions`: the member's magazine writing
 * beyond their bylined articles. Comments they left under articles, their
 * comments in the editorial margin, their messages on a desk piece, the
 * pitches and writer applications they sent (an application with the review
 * note `toWriterApplicationDTO` addresses to the applicant), and the
 * articles they translated. The desk's pass notes on a pitch stay out.
 */
@ExportContributor({
  covers: [
    MagazineReaderComment,
    MagazineArticleComment,
    MagazinePieceMessage,
    MagazinePitch,
    MagazineWriterApplication,
    MagazineArticle,
  ],
})
export class MagazineContributionsExportContributor implements DataExportContribution {
  readonly category = 'magazine';
  readonly archiveKey = 'magazineContributions';

  constructor(
    @InjectRepository(MagazineReaderComment)
    private readonly readerComments: Repository<MagazineReaderComment>,
    @InjectRepository(MagazineArticleComment)
    private readonly editorialComments: Repository<MagazineArticleComment>,
    @InjectRepository(MagazinePieceMessage)
    private readonly pieceMessages: Repository<MagazinePieceMessage>,
    @InjectRepository(MagazinePitch)
    private readonly pitches: Repository<MagazinePitch>,
    @InjectRepository(MagazineWriterApplication)
    private readonly writerApplications: Repository<MagazineWriterApplication>,
    @InjectRepository(MagazineAuthor)
    private readonly magazineAuthors: Repository<MagazineAuthor>,
    @InjectRepository(MagazineArticle)
    private readonly magazineArticles: Repository<MagazineArticle>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const byCreatedAt = { order: { createdAt: 'ASC' as const } };
    const [
      readerComments,
      editorialComments,
      pieceMessages,
      pitches,
      applications,
      author,
    ] = await Promise.all([
      this.readerComments.find({ where: { authorId: userId }, ...byCreatedAt }),
      this.editorialComments.find({
        where: { authorId: userId },
        ...byCreatedAt,
      }),
      this.pieceMessages.find({ where: { authorId: userId }, ...byCreatedAt }),
      this.pitches.find({ where: { submitterId: userId }, ...byCreatedAt }),
      this.writerApplications.find({ where: { userId }, ...byCreatedAt }),
      this.magazineAuthors.findOne({ where: { userId } }),
    ]);
    // A translation points at the translator's `magazine_author` row, so a
    // member who never wrote for the magazine has none and no translations.
    const translations = author
      ? await this.magazineArticles.find({
          where: { translatorAuthorId: author.id },
          ...byCreatedAt,
        })
      : [];
    return [
      ...readerComments.map((comment) => ({
        type: 'readerComment' as const,
        id: comment.id,
        articleId: comment.articleId,
        parentId: comment.parentId,
        body: comment.body,
        createdAt: comment.createdAt.toISOString(),
        editedAt: isoOrNull(comment.editedAt),
        deletedAt: isoOrNull(comment.deletedAt),
      })),
      ...editorialComments.map((comment) => ({
        type: 'editorialComment' as const,
        id: comment.id,
        articleId: comment.articleId,
        blockId: comment.blockId,
        parentId: comment.parentId,
        body: comment.body,
        resolved: comment.resolved,
        createdAt: comment.createdAt.toISOString(),
      })),
      ...pieceMessages.map((message) => ({
        type: 'pieceMessage' as const,
        id: message.id,
        pieceId: message.pieceId,
        body: message.body,
        createdAt: message.createdAt.toISOString(),
      })),
      ...pitches.map((pitch) => ({
        type: 'pitch' as const,
        id: pitch.id,
        title: pitch.title,
        note: pitch.note,
        tags: pitch.tags,
        suggestFormat: pitch.suggestFormat,
        status: pitch.status,
        issueId: pitch.issueId,
        returnedAt: isoOrNull(pitch.returnedAt),
        createdAt: pitch.createdAt.toISOString(),
      })),
      ...applications.map((application) => ({
        type: 'writerApplication' as const,
        id: application.id,
        pitchNote: application.pitchNote,
        sampleText: application.sampleText,
        sampleLink: application.sampleLink,
        status: application.status,
        reviewNote: application.reviewNote,
        createdAt: application.createdAt.toISOString(),
        reviewedAt: isoOrNull(application.reviewedAt),
      })),
      ...translations.map((article) => ({
        type: 'translation' as const,
        id: article.id,
        slug: article.slug,
        title: article.title,
        locale: article.locale,
        translationOfArticleId: article.translationOfArticleId,
        lifecycle: article.lifecycle,
        publishedAt: isoOrNull(article.publishedAt),
        createdAt: article.createdAt.toISOString(),
      })),
    ];
  }
}

/**
 * `magazine` -> `magazinePayments`: the money side of each desk piece the
 * member wrote. The agreed fee and expenses, the currency, the member's own
 * invoice reference, the payment terms and where the payment stands. The
 * desk's free-text fee and expense notes stay out: they are the desk's
 * working record and can name other staff.
 */
@ExportContributor({ covers: [MagazinePayment] })
export class MagazinePaymentsExportContributor implements DataExportContribution {
  readonly category = 'magazine';
  readonly archiveKey = 'magazinePayments';

  constructor(
    @InjectRepository(MagazinePayment)
    private readonly payments: Repository<MagazinePayment>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.payments
      .createQueryBuilder('payment')
      .innerJoin(MagazinePiece, 'piece', 'payment.pieceId = piece.id')
      .where('piece.writerId = :userId', { userId })
      .orderBy('payment.createdAt', 'ASC')
      .getMany();
    return rows.map((payment) => ({
      id: payment.id,
      pieceId: payment.pieceId,
      currency: payment.currency,
      feeAmount: payment.feeAmount,
      expensesAmount: payment.expensesAmount,
      invoice: payment.invoice,
      filedOn: payment.filedOn,
      terms: payment.terms,
      dueOn: payment.dueOn,
      status: payment.status,
      paidOn: payment.paidOn,
      createdAt: payment.createdAt.toISOString(),
      updatedAt: payment.updatedAt.toISOString(),
    }));
  }
}

/**
 * `magazine` -> `magazineArticleVersions`: the earlier snapshots of the
 * articles bylined to the member, each with its label and the block content
 * it froze, oldest first. Read through a join on the article and its
 * `magazine_author` row, so only the member's own articles contribute. Who
 * took a snapshot stays out (it is often an editor); `isSavedByYou` says
 * whether the member took it themselves.
 */
@ExportContributor({ covers: [MagazineArticleVersion] })
export class MagazineArticleVersionsExportContributor implements DataExportContribution {
  readonly category = 'magazine';
  readonly archiveKey = 'magazineArticleVersions';

  constructor(
    @InjectRepository(MagazineArticleVersion)
    private readonly articleVersions: Repository<MagazineArticleVersion>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const versions = await this.articleVersions
      .createQueryBuilder('version')
      .innerJoin(MagazineArticle, 'article', 'version.articleId = article.id')
      .innerJoin(MagazineAuthor, 'author', 'article.authorId = author.id')
      .where('author.userId = :userId', { userId })
      .orderBy('version.createdAt', 'ASC')
      .addOrderBy('version.id', 'ASC')
      .getMany();
    return versions.map((version) => ({
      id: version.id,
      articleId: version.articleId,
      label: version.label,
      blocks: version.blocks,
      isSavedByYou: version.authorId === userId,
      createdAt: version.createdAt.toISOString(),
    }));
  }
}
