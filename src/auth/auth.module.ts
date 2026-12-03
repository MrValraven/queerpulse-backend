import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtSignOptions } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AccountDeactivation } from '../account/entities/account-deactivation.entity';
import { AccountReauthToken } from '../account/entities/account-reauth-token.entity';
import { DeletionRequest } from '../account/entities/deletion-request.entity';
import { EmailSuppression } from '../account/entities/email-suppression.entity';
import { Notification } from '../notifications/entities/notification.entity';
import { MemberPreferences } from '../preferences/entities/member-preferences.entity';
import { MediaCropsModule } from '../media-crops/media-crops.module';
import { FeatureAccessModule } from '../early-access/feature-access.module';
import { UsersModule } from '../users/users.module';
import { MembershipModule } from '../membership/membership.module';
import { VouchModule } from '../vouch/vouch.module';
import { ConnectionsModule } from '../connections/connections.module';
import { PlatformSettingsModule } from '../platform-settings/platform-settings.module';
import { PushModule } from '../push/push.module';
import { User } from '../users/entities/user.entity';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { AuthMaintenanceService } from './auth-maintenance.service';
import { RefreshToken } from './entities/refresh-token.entity';
import { IdentityRelinkCandidate } from './entities/identity-relink-candidate.entity';
import { GoogleStrategy } from './strategies/google.strategy';
import { JwtStrategy } from './strategies/jwt.strategy';
import { RefreshSessionThrottlerGuard } from './refresh-session-throttler.guard';
import { SocketTicketThrottlerGuard } from './socket-ticket-throttler.guard';
import {
  SocketTicketService,
  socketTicketService,
} from './socket-ticket.service';
import { EmailCodeController } from './email-code/email-code.controller';
import { EmailCodeMailer } from './email-code/email-code.mailer';
import { EmailCodeService } from './email-code/email-code.service';
import {
  EmailCodeJoinRequestDailyAddressThrottlerGuard,
  EmailCodeRequestAddressThrottlerGuard,
  EmailCodeRequestIpThrottlerGuard,
  EmailCodeVerifyIpThrottlerGuard,
} from './email-code/email-code-throttler.guards';
import { EmailSignInChallenge } from './email-code/email-sign-in-challenge.entity';
import { SessionsExportContributor } from './auth-export-contributors';

@Module({
  imports: [
    UsersModule,
    MembershipModule,
    // VouchModule: signup auto-vouches the inviter for the member they
    // personally invited (AuthService.validateOrCreateGoogleUser). VouchModule
    // depends only on UsersModule, so this adds no dependency cycle.
    VouchModule,
    // ConnectionsModule: signup auto-connects the inviter with the member they
    // personally invited (AuthService.validateOrCreateGoogleUser), alongside the
    // auto-vouch. ConnectionsModule imports only Users/Social — neither imports
    // AuthModule — so this adds no dependency cycle.
    ConnectionsModule,
    PlatformSettingsModule,
    // PushModule: `POST /auth/logout` removes this device's push subscription
    // (`PushService.removeSubscription`) in the same request that revokes the
    // session (ENG-225). A plain import with no `forwardRef`: nothing in
    // PushModule's import graph (Users, Chat, Social, Connections,
    // Notifications) imports AuthModule, so this adds no dependency cycle.
    PushModule,
    // Batched crop lookup (`MediaCropService.getMany`) for `GET /auth/me`'s
    // `profile.avatarUrl` sibling `avatarCrop`.
    MediaCropsModule,
    // FeatureAccessService for `GET /auth/me`'s `earlyAccessFeatures`.
    // FeatureAccessModule is entity-only and imports nothing else, so this
    // adds no dependency cycle.
    FeatureAccessModule,
    PassportModule,
    // User: JwtStrategy re-reads status/role per request so bans take effect
    // immediately rather than lagging by the access-token TTL.
    // EmailSuppression: the erasure suppression list, consulted on the
    // new-account signup path. Owned by `src/account` (which writes it during
    // erasure); registered here read-side only, the same way `AccountModule`
    // registers `RefreshToken`.
    // AccountDeactivation / DeletionRequest: the reactivate-on-sign-in path
    // (`AuthService.reactivateIfDeactivated`) needs to tell a reversible
    // pause apart from a pending erasure — only the former is undone by
    // signing in. Read-side registration, same pattern as EmailSuppression.
    // Notification: read-side only, so `GET /auth/me` can surface a suspended
    // member's latest `moderation_outcome` reason on the account-suspended /
    // account-banned page (they're locked out of every gated endpoint, so the
    // reason has to ride on `me`). Same read-side registration pattern as
    // EmailSuppression/AccountDeactivation above — injecting NotificationsService
    // would pull NotificationsModule (and its SocialModule graph) into AuthModule.
    // UserStaffRole: read-side only, same pattern again — `GET /auth/me` also
    // surfaces the caller's additive staff-role grants (`staffRolesFor`) so the
    // frontend capability layer (`useMyStaffRoles`) has them without a second
    // fetch. `UsersModule` isn't the owner of this entity's writes (that's
    // `AdminMembersModule`), so it registers its own copy too.
    // MemberPreferences: read-side only, and for one column —
    // `login_alerts_enabled`, checked before `AuthService.issueTokens` emits a
    // new-device sign-in alert. Registered here for the same reason as
    // everything above it: importing `PreferencesModule` would add an edge out
    // of AuthModule, which most of the platform already imports.
    // `PreferencesService` still owns every write to this row.
    TypeOrmModule.forFeature([
      RefreshToken,
      User,
      EmailSuppression,
      AccountDeactivation,
      DeletionRequest,
      Notification,
      UserStaffRole,
      MemberPreferences,
      // Write-side here (unlike the read-only entities above): the step-up
      // reauth OAuth round trip (`AuthController.googleCallback`'s `reauth`
      // branch, via `AuthService.mintReauthToken`) is what writes this row.
      // `AccountService.assertReauth` still owns reading it back.
      AccountReauthToken,
      // Write-side too (PRD-06): the sign-up path records the Google subject
      // that presented an existing account's verified address before it rejects
      // the sign-in. `AdminMembersModule` registers its own copy for the admin
      // console that decides those rows.
      IdentityRelinkCandidate,
      // Write-side, owned here: `EmailCodeService` issues and spends these sign-in code rows.
      EmailSignInChallenge,
    ]),
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.getOrThrow<string>('auth.jwtAccessSecret'),
        signOptions: {
          expiresIn: config.get<string>(
            'auth.jwtAccessTtl',
            '15m',
          ) as JwtSignOptions['expiresIn'],
        },
      }),
    }),
  ],
  controllers: [AuthController, EmailCodeController],
  providers: [
    AuthService,
    AuthMaintenanceService,
    GoogleStrategy,
    JwtStrategy,
    EmailCodeService,
    EmailCodeMailer,
    // Registered for the same reason `StorageModule` registers
    // `UserPresignThrottlerGuard`: the guard resolves under DI either way,
    // because `ThrottlerModule` is `@Global()`, so listing it here is about
    // making the enhancer visible to anyone reading the module rather than
    // about making it work. It throttles `POST /auth/refresh` per refresh
    // credential instead of per client IP.
    RefreshSessionThrottlerGuard,
    // Same reason as `RefreshSessionThrottlerGuard` immediately above:
    // throttles `POST /auth/socket-ticket` per signed-in member.
    SocketTicketThrottlerGuard,
    // Same reason again: the per-IP and per-IP+address limits on the
    // `/auth/email-code` routes (`EmailCodeController`).
    EmailCodeRequestIpThrottlerGuard,
    EmailCodeRequestAddressThrottlerGuard,
    EmailCodeJoinRequestDailyAddressThrottlerGuard,
    EmailCodeVerifyIpThrottlerGuard,
    // A `useValue` provider, deliberately, rather than the usual
    // `useClass`/bare-class shorthand: this MUST resolve to the same
    // process-wide `socketTicketService` singleton `ChatGateway`
    // (chat.gateway.ts) imports directly and redeems against. See
    // `SocketTicketService`'s own doc ("Sharing across two modules without a
    // DI import") for why a second, DI-constructed instance here would
    // silently split the ticket store in two and make every redemption fail
    // as "unknown ticket".
    { provide: SocketTicketService, useValue: socketTicketService },
    SessionsExportContributor,
  ],
  exports: [AuthService],
})
export class AuthModule {}
