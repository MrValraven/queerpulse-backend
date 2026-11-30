import { MemberRef } from '../common/member-ref';
import { CommunityKind } from '../communities/entities/community.entity';
import {
  ReadingGroupProposal,
  ReadingGroupProposalFormat,
  ReadingGroupProposalStatus,
} from './entities/reading-group-proposal.entity';

/** Display-ready proposer on an admin oversight row. Composed from a
 * `MemberRef` so no raw profile columns leak. */
export interface AdminPersonDTO {
  slug: string;
  name: string;
  avatarUrl: string | null;
}

export function toAdminPerson(ref: MemberRef | null): AdminPersonDTO | null {
  if (!ref) return null;
  return {
    slug: ref.slug,
    name: `${ref.firstName} ${ref.lastName}`.trim(),
    avatarUrl: ref.avatarUrl,
  };
}

/**
 * One reading-group-proposal row on the admin oversight surface — a member
 * proposing a new group via "Start your own group". Hand-mapped from the entity;
 * the proposer is resolved to an `AdminPersonDTO` (never a raw profile row), and
 * only the fields the member themselves entered are carried through.
 */
export interface AdminReadingGroupProposalDTO {
  id: string;
  member: AdminPersonDTO | null;
  clubName: string | null;
  book: string;
  why: string | null;
  format: ReadingGroupProposalFormat;
  maxPeople: number;
  createdAt: string;
  // Admin decision lifecycle. `decidedAt`/`decisionNote` are null while the
  // proposal is still `pending`. `decidedBy` is intentionally NOT exposed — the
  // oversight surface shows the outcome, not which staff member made it.
  status: ReadingGroupProposalStatus;
  decidedAt: string | null;
  decisionNote: string | null;
  // The community an approval actually created, or null for a proposal that is
  // still pending, was declined/archived, or was approved before LOC-19 made
  // approval create anything at all. The console renders it as a link built
  // with `communityHref` so a reviewer can see the outcome of their own
  // decision, and its presence is what makes a repeat approve a no-op.
  createdCommunitySlug: string | null;
  // The kind of the created community, so the console picks the right link
  // prefix. Null when there is no created community or it has since been
  // deleted.
  createdCommunityKind: CommunityKind | null;
}

export interface AdminReadingGroupProposalsPageDTO {
  items: AdminReadingGroupProposalDTO[];
  total: number;
  page: number;
  pageSize: number;
}

export function toAdminReadingGroupProposalDTO(
  proposal: ReadingGroupProposal,
  member: MemberRef | null,
  createdCommunityKind: CommunityKind | null,
): AdminReadingGroupProposalDTO {
  return {
    id: proposal.id,
    member: toAdminPerson(member),
    clubName: proposal.clubName ?? null,
    book: proposal.book,
    why: proposal.why ?? null,
    format: proposal.format,
    maxPeople: proposal.maxPeople,
    createdAt: proposal.createdAt.toISOString(),
    status: proposal.status,
    decidedAt: proposal.decidedAt ? proposal.decidedAt.toISOString() : null,
    decisionNote: proposal.decisionNote ?? null,
    createdCommunitySlug: proposal.createdCommunitySlug ?? null,
    createdCommunityKind,
  };
}
