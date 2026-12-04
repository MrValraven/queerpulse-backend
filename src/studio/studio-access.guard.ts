import { Injectable } from '@nestjs/common';
import { grantGuard } from '../feature-access-grants/feature-grant-guard';
import { StudioAccessService } from './studio-access.service';
import { studioError } from './studio.constants';

/**
 * Studio v1: passes a member holding a Studio access grant and answers
 * everyone else 403 `studio_access_required` (see `grantGuard`). Bound after
 * `ActiveMemberGuard` on every Studio member route except `GET /studio/me`,
 * which answers `hasAccess: false` so the frontend can choose what to render.
 */
@Injectable()
export class StudioAccessGuard extends grantGuard(StudioAccessService, () =>
  studioError('studio_access_required'),
) {}
