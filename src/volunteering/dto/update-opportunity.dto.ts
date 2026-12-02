import { PartialType } from '@nestjs/mapped-types';
import { CreateOpportunityDto } from './create-opportunity.dto';

// `handle` is inherited (optional) so a stray value in the payload doesn't
// trip `forbidNonWhitelisted`, but `VolunteeringService.update`'s
// `UpdateOpportunityInput` type omits it and never reads it: slugs never
// change post-creation (mirrors `UpdateCompanyDto`).
// `team` IS read on PATCH (SEC-112): each member it names who holds no team
// row yet gets a pending invite; nobody is removed and nobody who declined or
// left is asked again.
// `partnerSlug`/`communitySlug` are read on PATCH too, re-resolving (or
// clearing) the opportunity's organisation link. Re-sending the slug already
// linked keeps it without re-checking ownership, and setting one side clears
// the other (see `VolunteeringService.update`).
export class UpdateOpportunityDto extends PartialType(CreateOpportunityDto) {}
