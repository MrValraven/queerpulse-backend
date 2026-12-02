import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';

/**
 * SEC-112. Naming a member on an opportunity's team is an invite they answer.
 *
 *  - `invited`: the poster named them and they have not answered. Never shown
 *    publicly; the poster alone sees it, in `pendingTeam` on their own detail.
 *  - `accepted`: they said yes, so "Who's already in" names them.
 *  - `declined`: they said no, or left the team after accepting. Kept as a row
 *    so a later save that names them again cannot re-invite them (the insert
 *    is `ON CONFLICT DO NOTHING` on the unique pair below).
 *
 * Stored as varchar under `CK_volunteer_opportunity_team_status`
 * (`AddVolunteerTeamInviteConsent1841520000000`).
 */
export enum VolunteerTeamStatus {
  Invited = 'invited',
  Accepted = 'accepted',
  Declined = 'declined',
}

@Entity('volunteer_opportunity_team')
@Unique('UQ_volunteer_opportunity_team', ['opportunityId', 'userId'])
@Index('IDX_volunteer_opportunity_team_user_id_status', ['userId', 'status'])
export class VolunteerOpportunityTeam {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Index('IDX_volunteer_opportunity_team_opportunity_id')
  @Column({ type: 'uuid' })
  opportunityId!: string;

  @Index('IDX_volunteer_opportunity_team_user_id')
  @Column({ type: 'uuid' })
  userId!: string;

  @Column({
    type: 'varchar',
    length: 16,
    default: VolunteerTeamStatus.Invited,
  })
  status!: VolunteerTeamStatus;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
