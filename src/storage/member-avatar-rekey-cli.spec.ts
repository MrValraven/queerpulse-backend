import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * The CLI runs `main()` on import (it boots the whole app against the
 * database and the bucket), so this spec reads its source and the package
 * scripts. The state machine, the swap SQL and the coverage tripwire are
 * covered in `member-avatar-rekey.spec.ts`.
 */
const cliSource = readFileSync(
  join(__dirname, 'member-avatar-rekey-cli.ts'),
  'utf8',
);
const packageScripts = (
  JSON.parse(
    readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'),
  ) as { scripts: Record<string, string> }
).scripts;

describe('member-avatar-rekey-cli', () => {
  it('lists the operator steps in order: backfill, dry run, apply, wait, delete-old', () => {
    const stepMarkers = [
      'persona-image-backfill-cli.ts --apply',
      'pnpm run storage:rekey-avatars\n',
      'pnpm run storage:rekey-avatars --apply',
      'Wait 24 to 48 hours',
      'pnpm run storage:rekey-avatars --delete-old',
    ];
    const positions = stepMarkers.map((marker) => cliSource.indexOf(marker));
    expect(positions).not.toContain(-1);
    expect([...positions].sort((left, right) => left - right)).toEqual(
      positions,
    );
  });

  it('documents the production variants in the same order, forum realign before the dry run (SEC-170)', () => {
    const stepMarkers = [
      'node dist/storage/persona-image-backfill-cli.js --apply',
      'node dist/storage/slot-photo-realign-cli.js --apply --forum',
      'pnpm run storage:rekey-avatars:prod\n',
      'pnpm run storage:rekey-avatars:prod --apply',
      'pnpm run storage:rekey-avatars:prod --delete-old',
    ];
    const positions = stepMarkers.map((marker) => cliSource.indexOf(marker));
    expect(positions).not.toContain(-1);
    expect([...positions].sort((left, right) => left - right)).toEqual(
      positions,
    );
  });

  it('wires both forum photo ports to the read-only forum statements (SEC-170)', () => {
    expect(cliSource).toContain(
      'buildForumPhotoAvatarCountStatement(plan.forumPhotoColumns)',
    );
    expect(cliSource).toContain(
      'buildForumPhotoHeldKeysStatement(plan.forumPhotoColumns)',
    );
  });

  it('says old keys keep working until --delete-old', () => {
    expect(cliSource).toContain('old keys keep working until --delete-old');
  });

  it('wires both package scripts', () => {
    expect(packageScripts['storage:rekey-avatars']).toBe(
      'ts-node -r tsconfig-paths/register src/storage/member-avatar-rekey-cli.ts',
    );
    expect(packageScripts['storage:rekey-avatars:prod']).toBe(
      'node dist/storage/member-avatar-rekey-cli.js',
    );
  });

  it('never imports the persona backfill CLI, which runs main() on import', () => {
    expect(cliSource).not.toMatch(/from '\.\/persona-image-backfill-cli'/);
  });

  it('never prints a raw error, whose message can quote a legacy key', () => {
    expect(cliSource).not.toMatch(/console\.\w+\(\s*error\s*\)/);
    expect(cliSource).not.toMatch(/,\s*error\s*\);/);
  });
});
