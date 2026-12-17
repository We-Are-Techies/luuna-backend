import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import {
  ApiCookieAuth,
  ApiOkResponse,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiConflictResponse,
  ApiBadRequestResponse,
} from '@nestjs/swagger';
import type { Response, Request } from 'express';
import { AuthService } from './auth.service';
import { LoginDto } from './dto/login.dto';
import { SignupDto } from './dto/signup.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { VerifyEmailDto } from './dto/verify-email.dto';
import { JwtRefreshGuard } from './guards/jwt-refresh.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { JwtPayload } from './interfaces/jwt-payload.interface';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { ConfigService } from '@nestjs/config';
import { getGoogleProfile } from './google-oauth';

const googleCookie = 'google_oauth_transaction';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly activityLogService: ActivityLogService,
    private readonly configService: ConfigService,
  ) {}

  @Get('google')
  googleLogin(@Res() res: Response) {
    const config = this.googleConfig();
    if (!config.clientId || !config.clientSecret) {
      return res.redirect(this.googleFailureUrl('unavailable'));
    }

    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    res.cookie(googleCookie, `${state}.${verifier}`, {
      path: new URL(config.callbackUrl).pathname,
      secure: config.callbackUrl.startsWith('https://'),
      httpOnly: true,
      sameSite: 'lax',
      maxAge: 10 * 60 * 1000,
    });
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.callbackUrl,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString();
    return res.redirect(url.href);
  }

  @Get('google/callback')
  async googleCallback(@Req() req: Request, @Res() res: Response) {
    const config = this.googleConfig();
    const transaction: unknown = req.cookies?.[googleCookie];
    res.clearCookie(googleCookie, {
      path: new URL(config.callbackUrl).pathname,
    });
    const [state, verifier] =
      typeof transaction === 'string' ? transaction.split('.') : [];
    const { code } = req.query;
    if (
      !config.clientId ||
      !config.clientSecret ||
      !state ||
      !verifier ||
      req.query.state !== state ||
      typeof code !== 'string' ||
      !code
    ) {
      return res.redirect(this.googleFailureUrl('failed'));
    }

    try {
      const profile = await getGoogleProfile(config, code, verifier);
      await this.authService.googleLogin(
        profile,
        res,
        req.ip,
        req.headers['user-agent'],
        req['sessionId'],
      );
    } catch {
      return res.redirect(this.googleFailureUrl('failed'));
    }
    return res.redirect(this.frontendUrl());
  }

  private frontendUrl() {
    return (
      this.configService.get<string>('auth.frontendUrl') ||
      'http://localhost:3000'
    );
  }

  private googleFailureUrl(error: string) {
    const url = new URL('/login', this.frontendUrl());
    url.searchParams.set('google', error);
    return url.href;
  }

  private googleConfig() {
    return {
      clientId:
        this.configService.get<string>('GOOGLE_CLIENT_ID')?.trim() ?? '',
      clientSecret:
        this.configService.get<string>('GOOGLE_CLIENT_SECRET')?.trim() ?? '',
      callbackUrl:
        this.configService.get<string>('GOOGLE_CALLBACK_URL')?.trim() ||
        'http://localhost:3001/auth/google/callback',
    };
  }

  @Post('signup')
  @HttpCode(HttpStatus.CREATED)
  @ApiOkResponse({
    description:
      'Registration successful. Please check your email to verify your account.',
  })
  @ApiConflictResponse({ description: 'Email already in use' })
  signup(@Body() signupDto: SignupDto, @Req() req: Request) {
    return this.authService.signup(
      signupDto,
      req.ip,
      req.headers['user-agent'],
      req['sessionId'],
    );
  }

  @Get('verify-email/validate')
  @ApiOkResponse({ description: 'Returns VALID, EXPIRED, USED, or INVALID' })
  validateVerifyEmailToken(@Query('token') token: string) {
    return this.authService.validateVerifyEmailToken(token);
  }

  @Post('verify-email')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ description: 'Your email has been verified successfully.' })
  @ApiBadRequestResponse({ description: 'Token invalid, used, or expired' })
  verifyEmail(@Body() verifyEmailDto: VerifyEmailDto, @Req() req: Request) {
    return this.authService.verifyEmail(
      verifyEmailDto.token,
      req.ip,
      req.headers['user-agent'],
      req['sessionId'],
    );
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ description: 'Successfully authenticated.' })
  @ApiUnauthorizedResponse({ description: 'Invalid email or password.' })
  login(
    @Body() loginDto: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.authService.login(
      loginDto,
      res,
      req.ip,
      req.headers['user-agent'],
      req['sessionId'],
    );
  }

  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({
    description: 'If the account exists, a reset link has been sent.',
  })
  forgotPassword(
    @Body() forgotPasswordDto: ForgotPasswordDto,
    @Req() req: Request,
  ) {
    return this.authService.forgotPassword(
      forgotPasswordDto,
      req.ip,
      req.headers['user-agent'],
      req['sessionId'],
    );
  }

  @Get('reset-password/validate')
  @ApiOkResponse({ description: 'Returns VALID, EXPIRED, USED, or INVALID' })
  validateResetToken(@Query('token') token: string) {
    return this.authService.validateResetToken(token);
  }

  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ description: 'Password reset successful.' })
  @ApiBadRequestResponse({ description: 'Token invalid, used, or expired' })
  resetPassword(
    @Body() resetPasswordDto: ResetPasswordDto,
    @Req() req: Request,
  ) {
    return this.authService.resetPassword(
      resetPasswordDto,
      req.ip,
      req.headers['user-agent'],
      req['sessionId'],
    );
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtRefreshGuard)
  @ApiCookieAuth()
  @ApiOkResponse({ description: 'Tokens refreshed successfully.' })
  @ApiUnauthorizedResponse({ description: 'Invalid or expired refresh token.' })
  refresh(
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.authService.refresh(
      user,
      res,
      req.ip,
      req.headers['user-agent'],
    );
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtRefreshGuard) // Require refresh token for logout to identify user
  @ApiOkResponse({ description: 'Logged out successfully.' })
  async logout(
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.authService.logout(user.sub, res);
    await this.activityLogService.log({
      userId: user.sub,
      sessionId: req['sessionId'],
      moduleName: 'authentication',
      actionName: 'logout',
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      description: 'User logged out',
    });
    return { message: 'Logged out successfully.' };
  }

  @Post('logout-all')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtRefreshGuard)
  @ApiOkResponse({ description: 'Logged out from all devices successfully.' })
  async logoutAll(
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.authService.logoutAll(user.sub, res);
    await this.activityLogService.log({
      userId: user.sub,
      sessionId: req['sessionId'],
      moduleName: 'authentication',
      actionName: 'logout',
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      description: 'User logged out from all devices',
    });
    return { message: 'Logged out from all devices successfully.' };
  }
}
