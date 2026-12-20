import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { EmailService } from '../email/email.service';

const escape = (s: string) =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
const titles: Record<string, string> = {
  PENDING: 'Request received',
  SHIPPED: 'Replacement shipped',
  UNDER_REVIEW: 'We’re reviewing your request',
  MORE_INFO_REQUIRED: 'We need another look',
  AWAITING_STOCK: 'Approved · Waiting for stock',
  APPROVED: 'Replacement approved',
  REJECTED: 'Replacement declined',
  CANCELLED: 'Request cancelled',
  COMPLETED: 'Replacement delivered',
};

export function replacementEmail(
  name: string,
  number: string,
  order: string,
  product: string,
  status: string,
  message: string,
  url: string,
) {
  const title = titles[status];
  const subject = title + ' · ' + number;
  const intro = 'Hi ' + name + ', here’s an update on your replacement.';
  return {
    subject,
    text: [intro, title, number, order, product, message, url].join('\n'),
    html: `
<div style="background:#f5f4fc;padding:32px 12px;font:16px/1.6 Arial,sans-serif;color:#22233e">
<div style="max-width:540px;margin:auto;background:white;border-radius:20px;overflow:hidden">
<div style="padding:24px 30px;background:#5944cb;color:white;font-size:22px;letter-spacing:4px;font-weight:bold">◉ LUUNA</div>
<div style="padding:30px"><div style="font-size:12px;letter-spacing:2px;color:#6047cb">REPLACEMENTS &nbsp; / &nbsp; ${escape(number)}</div>
<h1 style="font-size:26px;line-height:1.25">${title}</h1>
<p>${escape(intro)}</p><p>${escape(message)}</p>
<div style="background:#f6f5fd;border-radius:12px;padding:18px;margin:24px 0"><b>${escape(product)}</b><br>Original order · ${escape(order)}</div>
<a href="${escape(url)}" style="display:inline-block;background:#5944cb;color:white;border-radius:9px;text-decoration:none;padding:12px 22px">View My Orders →</a>
<p style="color:#65647d;font-size:13px;margin-top:30px">Need help? Include your request number when contacting Luuna support.</p>
</div></div></div>`,
  };
}

@Injectable()
export class ReplacementMail implements OnModuleInit, OnModuleDestroy {
  constructor(
    private db: PrismaService,
    private email: EmailService,
    private config: ConfigService,
  ) {}
  private timer?: NodeJS.Timeout;
  private logger = new Logger(ReplacementMail.name);
  onModuleInit() {
    if (process.env.NODE_ENV !== 'test')
      this.timer = setInterval(
        () =>
          void this.flush().catch(() =>
            this.logger.error('Replacement mail queue unavailable'),
          ),
        15000,
      );
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
  async flush() {
    const where = {
      sentAt: null,
      retryAt: { lte: new Date() },
      attempts: { lt: 8 },
    };
    const events = await this.db.replacementEvent.findMany({
      where,
      take: 20,
      orderBy: { createdAt: 'asc' },
      include: {
        request: {
          include: {
            item: {
              include: {
                order: {
                  select: {
                    user: { select: { email: true, name: true } },
                    orderNumber: true,
                  },
                },
                product: { select: { name: true } },
              },
            },
          },
        },
      },
    });
    for (const e of events) {
      const claimed = await this.db.replacementEvent.updateMany({
        where: { ...where, id: e.id },
        data: {
          attempts: { increment: 1 },
          retryAt: new Date(Date.now() + 120000 * 2 ** e.attempts),
        },
      });
      if (!claimed.count) continue;
      const { order, product } = e.request.item;
      try {
        const url = new URL(
          '/profile/myorders',
          this.config.get<string>('auth.frontendUrl') || 'https://luuna.in',
        ).href;
        await this.email.sendPaymentEmail(
          order.user.email,
          replacementEmail(
            order.user.name || 'there',
            e.request.number,
            order.orderNumber,
            product.name,
            e.status,
            e.message,
            url,
          ),
        );
        await this.db.replacementEvent.update({
          where: { id: e.id },
          data: { sentAt: new Date() },
        });
      } catch {
        this.logger.error('Replacement notification failed ' + e.id);
      }
    }
  }
}
