import {
  ArgumentsHost,
  BadRequestException,
  HttpException,
  HttpStatus,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { ConfigService } from '@nestjs/config';
import { OAuthCallbackFilter } from './oauth-callback.filter';
import { OAuthCallbackError } from '../errors/oauth-callback.error';
import { encodeOAuthState } from '../oauth-state';

function hostFor(
  redirect: jest.Mock<void, [string]>,
  query: Record<string, unknown> = {},
): ArgumentsHost {
  return {
    switchToHttp: () => ({
      getResponse: () => ({ redirect }),
      getRequest: () => ({ query }),
    }),
  } as unknown as ArgumentsHost;
}

function makeFilter(): OAuthCallbackFilter {
  const config = {
    getOrThrow: jest.fn().mockReturnValue('https://app.example.com'),
  };
  return new OAuthCallbackFilter(config as unknown as ConfigService);
}

describe('OAuthCallbackFilter', () => {
  it('redirects an OAuth failure to the frontend login with the error code', () => {
    const redirect = jest.fn<void, [string]>();

    makeFilter().catch(
      new OAuthCallbackError('access_denied'),
      hostFor(redirect),
    );

    expect(redirect).toHaveBeenCalledWith(
      'https://app.example.com/auth/sign-in?error=access_denied',
    );
  });

  it('sends a cancelled step-up reauth back to the page it started on (PRD-502)', () => {
    const redirect = jest.fn<void, [string]>();
    const state = encodeOAuthState({
      nonce: 'n-1',
      redirect: '/settings/data/export',
      reauth: true,
    });

    makeFilter().catch(
      new OAuthCallbackError('access_denied'),
      hostFor(redirect, { state, error: 'access_denied' }),
    );

    const landed = new URL(redirect.mock.calls[0]![0]);
    expect(landed.origin + landed.pathname).toBe(
      'https://app.example.com/settings/data/export',
    );
    expect(new URLSearchParams(landed.hash.slice(1)).get('reauthError')).toBe(
      'access_denied',
    );
  });

  describe('every other exception on the callback route (ENG-734)', () => {
    let loggerError: jest.SpyInstance;
    let loggerWarn: jest.SpyInstance;

    beforeEach(() => {
      loggerError = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      loggerWarn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
    });

    afterEach(() => {
      loggerError.mockRestore();
      loggerWarn.mockRestore();
    });

    it('turns a throttler 429 into a rate_limited redirect', () => {
      const redirect = jest.fn<void, [string]>();

      makeFilter().catch(new ThrottlerException(), hostFor(redirect));

      expect(redirect).toHaveBeenCalledWith(
        'https://app.example.com/auth/sign-in?error=rate_limited',
      );
      expect(loggerError).not.toHaveBeenCalled();
    });

    it('turns any 429 HttpException into rate_limited', () => {
      const redirect = jest.fn<void, [string]>();

      makeFilter().catch(
        new HttpException('Too Many Requests', HttpStatus.TOO_MANY_REQUESTS),
        hostFor(redirect),
      );

      expect(redirect).toHaveBeenCalledWith(
        'https://app.example.com/auth/sign-in?error=rate_limited',
      );
    });

    it('maps a coded lockdown refusal to its own code', () => {
      const redirect = jest.fn<void, [string]>();

      makeFilter().catch(
        new ServiceUnavailableException({
          statusCode: 503,
          error: 'Service Unavailable',
          code: 'PLATFORM_LOCKED',
          message: 'Down for maintenance',
        }),
        hostFor(redirect),
      );

      expect(redirect).toHaveBeenCalledWith(
        'https://app.example.com/auth/sign-in?error=platform_locked',
      );
      expect(loggerError).not.toHaveBeenCalled();
    });

    it('sends an uncoded 4xx to the generic oauth_failed notice', () => {
      const redirect = jest.fn<void, [string]>();

      makeFilter().catch(new BadRequestException('nope'), hostFor(redirect));

      expect(redirect).toHaveBeenCalledWith(
        'https://app.example.com/auth/sign-in?error=oauth_failed',
      );
    });

    it('turns a plain Error into internal_error and logs its stack', () => {
      const redirect = jest.fn<void, [string]>();
      const failure = new Error('connection terminated');

      makeFilter().catch(failure, hostFor(redirect));

      expect(redirect).toHaveBeenCalledWith(
        'https://app.example.com/auth/sign-in?error=internal_error',
      );
      expect(loggerError).toHaveBeenCalledWith(
        expect.stringContaining('connection terminated'),
      );
    });

    it('sends a reauth that hit the rate limit back to its page', () => {
      const redirect = jest.fn<void, [string]>();
      const state = encodeOAuthState({
        nonce: 'n-1',
        redirect: '/settings/account/delete',
        reauth: true,
      });

      makeFilter().catch(
        new ThrottlerException(),
        hostFor(redirect, { state }),
      );

      const landed = new URL(redirect.mock.calls[0]![0]);
      expect(landed.origin + landed.pathname).toBe(
        'https://app.example.com/settings/account/delete',
      );
      expect(new URLSearchParams(landed.hash.slice(1)).get('reauthError')).toBe(
        'rate_limited',
      );
    });

    it('does not redirect a response that already started', () => {
      const redirect = jest.fn<void, [string]>();
      const host = {
        switchToHttp: () => ({
          getResponse: () => ({ redirect, headersSent: true }),
          getRequest: () => ({ query: {} }),
        }),
      } as unknown as ArgumentsHost;

      makeFilter().catch(new Error('late failure'), host);

      expect(redirect).not.toHaveBeenCalled();
      expect(loggerError).toHaveBeenCalled();
    });
  });

  it('keeps a reauth failure on the app origin when the redirect is unsafe', () => {
    const redirect = jest.fn<void, [string]>();
    const state = encodeOAuthState({
      nonce: 'n-1',
      redirect: '//evil.example',
      reauth: true,
    });

    makeFilter().catch(
      new OAuthCallbackError('server_error'),
      hostFor(redirect, { state }),
    );

    const landed = new URL(redirect.mock.calls[0]![0]);
    expect(landed.origin).toBe('https://app.example.com');
    expect(new URLSearchParams(landed.hash.slice(1)).get('reauthError')).toBe(
      'server_error',
    );
  });
});
