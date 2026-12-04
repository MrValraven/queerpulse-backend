import {
  MEMBER_TAKEDOWN_SUBJECT_TYPE,
  memberNotTakenDownSql,
} from './subprofile-owner-member-gates';

describe('memberNotTakenDownSql', () => {
  it('spells the member takedown through the moderation subject, keyed by the profile slug or the user id', () => {
    expect(memberNotTakenDownSql('"se"."endorser_id"')).toBe(
      'NOT EXISTS (SELECT 1 FROM "content_moderation" "member_gate_takedown" WHERE "member_gate_takedown"."subject_type" = \'member\' AND "member_gate_takedown"."subject_id" IN ((SELECT "member_gate_takedown_profile"."slug" FROM "profiles" "member_gate_takedown_profile" WHERE "member_gate_takedown_profile"."user_id" = "se"."endorser_id"), CAST("se"."endorser_id" AS text)) AND ("member_gate_takedown"."hidden_at" IS NOT NULL OR "member_gate_takedown"."removed_at" IS NOT NULL))',
    );
  });

  it('files member takedowns under the member subject type', () => {
    expect(MEMBER_TAKEDOWN_SUBJECT_TYPE).toBe('member');
  });
});
