import { ReplacementService } from '../replacement/replacement.service';
import { ReplacementMail } from '../replacement/replacement-mail';
import {
  ReplacementController,
  ReplacementAdminController,
} from '../replacement/replacement.controller';
import { EmailModule } from '../email/email.module';
import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { OrderController } from './order.controller';
import { OrderService } from './order.service';

import { ActivityLogModule } from '../activity-log/activity-log.module';

@Module({
  imports: [EmailModule, PrismaModule, ActivityLogModule],
  controllers: [
    ReplacementController,
    ReplacementAdminController,
    OrderController,
  ],
  providers: [ReplacementService, ReplacementMail, OrderService],
  exports: [OrderService],
})
export class OrderModule {}
