import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { hashSync } from 'bcryptjs';
import type { Response } from 'express';
import configuration from '../../configuration';
import { AuthService } from './auth.service';
import { TokenService } from '../token/token.service';
import type { JwtPayload } from './interfaces/jwt-payload.interface';

describe('session lifetimes', () => {
  const original = process.env;
  afterEach(() => {
    process.env = original;
  });
  it.each([
    ['15m', '7d', 900, 604800, true],
    ['9s', '37s', 9, 37, false],
    ['2m', '3h', 120, 10800, true],
  ] as const)(
    'uses %s and %s for login and renewal',
    async (access, refresh, a, r, rememberMe) => {
      process.env = {
        ...original,
        JWT_ACCESS_EXPIRES_IN: access,
        JWT_REFRESH_EXPIRES_IN: refresh,
      };
      const config = new ConfigService(configuration());
      const jwt = new JwtService();
      const user = {
        id: 'test',
        email: 'test@example.com',
        role: { name: 'admin', id: 'role' },
        isVerified: true,
        password: hashSync('test', 4),
      };
      const records: Date[] = [];
      const tokens = new TokenService(
        {
          token: {
            create: ({ data }: { data: { expiresAt: Date } }) =>
              records.push(data.expiresAt),
          },
        } as never,
        config,
      );
      const service = new AuthService(
        {
          findUserByEmail: () => user,
          resetFailedAttempts: jest.fn(),
        } as never,
        jwt,
        config,
        tokens,
        {} as never,
        { log: jest.fn() } as never,
        {
          getPermissionsForRole: () => [],
          getMenusForPermissions: () => [],
        } as never,
      );
      const cookies = new Map<
        string,
        { value: string; options: { httpOnly: boolean; maxAge?: number } }
      >();
      const res = {
        cookie: (
          name: string,
          value: string,
          options: { httpOnly: boolean; maxAge?: number },
        ) => cookies.set(name, { value, options }),
      } as unknown as Response;
      let result = await service.login(
        { email: user.email, password: 'test', rememberMe },
        res,
      );
      for (const step of [0, 1]) {
        expect(result.accessLifetimeSeconds).toBe(a);
        expect(result.user.role).toBe('admin');
        for (const [name, seconds, key] of [
          ['access_token', a, 'auth.jwtSecret'],
          ['refresh_token', r, 'auth.jwtRefreshSecret'],
        ] as const) {
          const cookie = cookies.get(name)!;
          const claims = jwt.verify<{ exp: number; iat: number }>(
            cookie.value,
            { secret: config.getOrThrow<string>(key) },
          );
          expect(claims.exp - claims.iat).toBe(seconds);
          expect(cookie.options.httpOnly).toBe(true);
          expect(cookie.options.maxAge).toBe(
            name === 'refresh_token' && !rememberMe
              ? undefined
              : seconds * 1000,
          );
        }
        expect(
          Math.abs(records[step].getTime() - Date.now() - r * 1000),
        ).toBeLessThan(2000);
        if (!step) {
          const payload = jwt.decode<JwtPayload>(
            cookies.get('refresh_token')!.value,
          );
          cookies.clear();
          result = await service.refresh(payload, res);
        }
      }
    },
  );
});
