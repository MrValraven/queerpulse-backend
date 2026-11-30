import { RequestMethod } from '@nestjs/common';
import type { CurrentUserData } from '../auth/decorators/current-user.decorator';
import { ConnectionsService } from '../connections/connections.service';
import { EventsService } from '../events/events.service';
import { allowsSharedUploads } from '../storage/shared-upload-handlers';
import type { UpdateMemberPhotoFramingDto } from './dto/update-member-photo-framing.dto';
import { LastActiveService } from './last-active.service';
import { NowInsightsService } from './now-insights.service';
import { ProfilesController } from './profiles.controller';
import type {
  MemberPhotoFramingResult,
  ProfilesService,
} from './profiles.service';

// `PATCH /profiles/me/photo-framing`: the route forwards the caller and the
// body to the service, is throttled, and keeps the strict upload-ownership rule.
describe('ProfilesController.updatePhotoFraming', () => {
  // Read off the prototype for route metadata only; it is never called unbound.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const handler = ProfilesController.prototype.updatePhotoFraming;
  const user: CurrentUserData = {
    userId: 'owner-1',
    email: 'owner@example.test',
    status: 'active',
    role: 'member',
  };
  const body: UpdateMemberPhotoFramingDto = {
    avatarUrl: 'avatars/owner-1/photo.jpg',
    framing: { focusX: 0.4, focusY: 0.6, zoom: 1.5 },
  };
  const result: MemberPhotoFramingResult = {
    photoFraming: { focusX: 0.4, focusY: 0.6, zoom: 1.5 },
  };

  let controller: ProfilesController;
  let service: { updatePhotoFraming: jest.Mock };

  beforeEach(() => {
    service = { updatePhotoFraming: jest.fn().mockResolvedValue(result) };
    controller = new ProfilesController(
      service as unknown as ProfilesService,
      {} as ConnectionsService,
      {} as LastActiveService,
      {} as NowInsightsService,
      {} as EventsService,
    );
  });

  it('forwards the caller and the body, and passes the result through', async () => {
    await expect(controller.updatePhotoFraming(user, body)).resolves.toBe(
      result,
    );
    expect(service.updatePhotoFraming).toHaveBeenCalledWith('owner-1', body);
  });

  it('is throttled at 30 saves a minute', () => {
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(30);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60_000);
  });

  it('is mounted at PATCH me/photo-framing', () => {
    expect(Reflect.getMetadata('path', handler)).toBe('me/photo-framing');
    expect(Reflect.getMetadata('method', handler)).toBe(RequestMethod.PATCH);
  });

  it('keeps the strict upload-ownership rule (own avatar only)', () => {
    expect(
      allowsSharedUploads('ProfilesController', 'updatePhotoFraming'),
    ).toBe(false);
  });
});
