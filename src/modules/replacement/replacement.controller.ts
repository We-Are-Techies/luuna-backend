import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Res,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { ReplacementReason } from '@prisma/client';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { PrismaService } from '../../prisma/prisma.service';
import { ReplacementService } from './replacement.service';

const upload = FilesInterceptor('files', 6, {
  limits: { fileSize: 50 * 1024 ** 2, fields: 5, fieldSize: 5000 },
});
@Controller('replacements')
@UseGuards(JwtAuthGuard)
export class ReplacementController {
  constructor(
    private service: ReplacementService,
    private db: PrismaService,
  ) {}
  @Get()
  mine(@CurrentUser() u: JwtPayload, @Query('orderId') orderId: string) {
    return this.service.list(u.sub, orderId);
  }
  @Post()
  @UseInterceptors(upload)
  create(
    @CurrentUser() u: JwtPayload,
    @Body()
    body: {
      itemId: string;
      quantity: string;
      reason: ReplacementReason;
      description?: string;
    },
    @UploadedFiles() files: { buffer: Buffer }[],
  ) {
    if (typeof body.itemId !== 'string') throw new BadRequestException();
    return this.service.submit(
      u.sub,
      body.itemId,
      Number(body.quantity),
      body.reason,
      body.description ?? '',
      files,
    );
  }
  @Post(':id/evidence')
  @UseInterceptors(upload)
  add(
    @CurrentUser() u: JwtPayload,
    @Param('id') id: string,
    @UploadedFiles() files: { buffer: Buffer }[],
  ) {
    return this.service.change(id, u.sub, 'evidence', '', files);
  }
  @Post(':id/cancel')
  cancel(@CurrentUser() u: JwtPayload, @Param('id') id: string) {
    return this.service.change(id, u.sub, 'cancel', 'Request cancelled.');
  }
  @Get('media/:id')
  async media(
    @CurrentUser() u: JwtPayload,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    const file = await this.db.replacementMedia.findFirst({
      where: {
        id,
        ...(u.role === 'Admin'
          ? {}
          : { request: { item: { order: { userId: u.sub } } } }),
      },
    });
    if (!file) throw new NotFoundException();
    res
      .set({
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      })
      .type(file.mime)
      .send(Buffer.from(file.content));
  }
}
@Controller('admin/replacements')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('Admin')
export class ReplacementAdminController {
  constructor(private service: ReplacementService) {}
  @Get()
  list() {
    return this.service.list();
  }
  @Post(':id/:action')
  decide(
    @CurrentUser() u: JwtPayload,
    @Param('id') id: string,
    @Param('action') action: string,
    @Body('message') message?: string,
  ) {
    if (!['approve', 'reject', 'review', 'request-evidence'].includes(action))
      throw new BadRequestException();
    return this.service.change(id, u.sub, action, message ?? '');
  }
}
