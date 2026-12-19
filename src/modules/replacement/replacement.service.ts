import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, ReplacementStatus, ReplacementReason } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { eligible, evidence } from './policy';

const summary = {
  item: {
    select: {
      quantity: true,
      product: { select: { name: true, sku: true, availableStock: true } },
      order: {
        select: {
          orderNumber: true,
          user: { select: { name: true, email: true } },
        },
      },
    },
  },
  media: { select: { id: true, mime: true } },
  history: {
    select: { status: true, message: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  },
  replacement: {
    select: {
      id: true,
      orderNumber: true,
      orderStatus: true,
      shipment: {
        select: {
          trackingNumber: true,
          courierName: true,
          shipmentStatus: true,
        },
      },
    },
  },
} satisfies Prisma.ReplacementRequestInclude;

@Injectable()
export class ReplacementService {
  constructor(private db: PrismaService) {}
  list(userId?: string, orderId?: string) {
    return this.db.replacementRequest.findMany({
      where: { item: { order: { userId, id: orderId } } },
      include: summary,
      orderBy: { createdAt: 'desc' },
    });
  }
  async submit(
    userId: string,
    itemId: string,
    quantity: number,
    reason: ReplacementReason,
    description: string,
    files: { buffer: Buffer }[],
  ) {
    if (
      !Number.isSafeInteger(quantity) ||
      quantity < 1 ||
      !Object.values(ReplacementReason).includes(reason) ||
      typeof description !== 'string' ||
      description.length > 1000 ||
      (reason === 'OTHER' && !description.trim())
    )
      throw new BadRequestException('Check quantity, reason and description');
    const media = evidence(files);
    return this.db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM order_items WHERE id=${itemId} FOR UPDATE`;
        const item = await tx.orderItem.findFirstOrThrow({
          where: { id: itemId, order: { userId } },
          include: {
            order: { include: { shipment: true } },
            replacements: {
              where: { status: { notIn: ['REJECTED', 'CANCELLED'] } },
            },
          },
        });
        const order = item.order;
        if (
          order.orderType !== 'REGULAR' ||
          order.orderStatus !== 'DELIVERED' ||
          !order.shipment.some(
            (s) =>
              s.shipmentStatus === 'DELIVERED' && eligible(s.deliveredDate),
          )
        )
          throw new BadRequestException(
            'Replacements are available for 72 hours after delivery',
          );
        if (
          item.replacements.reduce((n, r) => n + r.quantity, quantity) >
          item.quantity
        )
          throw new ConflictException('Quantity already requested');
        return tx.replacementRequest.create({
          data: {
            itemId,
            quantity,
            description: description.trim(),
            reason,
            number: 'REP-' + randomUUID().slice(0, 12).toUpperCase(),
            media: { create: media },
            history: {
              create: {
                actorId: userId,
                status: 'PENDING',
                message:
                  'We received your request and will review your photos.',
              },
            },
          },
        });
      },
      { timeout: 30000 },
    );
  }

  async change(
    id: string,
    actorId: string,
    action: string,
    message: string,
    files?: { buffer: Buffer }[],
  ) {
    if (typeof message !== 'string' || message.length > 1000)
      throw new BadRequestException('Invalid message');
    return this.db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM replacement_requests WHERE id=${id} FOR UPDATE`;
        const r = await tx.replacementRequest.findUnique({
          where: { id },
          include: {
            item: { include: { order: { include: { shipment: true } } } },
          },
        });
        if (!r) throw new NotFoundException();
        const { order, productId } = r.item;
        let status: ReplacementStatus;
        let replacementId: string | undefined;
        const open = r.status === 'PENDING' || r.status === 'UNDER_REVIEW';
        const customer = order.userId === actorId;
        let media: ReturnType<typeof evidence> | undefined;
        if (
          action === 'cancel' &&
          customer &&
          (open || r.status === 'MORE_INFO_REQUIRED')
        )
          status = 'CANCELLED';
        else if (
          action === 'evidence' &&
          customer &&
          r.status === 'MORE_INFO_REQUIRED'
        ) {
          media = evidence(files ?? []);
          status = 'PENDING';
          message = 'Additional evidence received.';
        } else if (action === 'review' && r.status === 'PENDING')
          status = 'UNDER_REVIEW';
        else if (
          (action === 'reject' || action === 'request-evidence') &&
          open &&
          message.trim()
        ) {
          status = action === 'reject' ? 'REJECTED' : 'MORE_INFO_REQUIRED';
        } else if (
          action === 'approve' &&
          (open || r.status === 'AWAITING_STOCK')
        ) {
          const address = order.shipment.find(
            (s) => s.shipmentStatus === 'DELIVERED',
          );
          if (!address || order.orderStatus !== 'DELIVERED')
            throw new ConflictException('Verify original delivery');
          const qty = r.quantity;
          const decrement = { decrement: qty };
          const allocated = await tx.product.updateMany({
            where: {
              id: productId,
              availableStock: { gte: qty },
              stock: { gte: qty },
            },
            data: { stock: decrement, availableStock: decrement },
          });
          if (!allocated.count) {
            if (!open) throw new ConflictException('Still awaiting stock');
            status = 'AWAITING_STOCK';
            message =
              'Approved. We will send your replacement when stock is available.';
          } else {
            const inventory = await tx.inventory.findMany({
              where: { productId },
              orderBy: { id: 'asc' },
            });
            let remaining = qty;
            for (const row of inventory) {
              const take = Math.min(
                remaining,
                row.availableStock,
                row.totalStock,
              );
              if (take <= 0) continue;
              const result = await tx.inventory.updateMany({
                where: {
                  id: row.id,
                  availableStock: { gte: take },
                  totalStock: { gte: take },
                },
                data: {
                  availableStock: { decrement: take },
                  totalStock: { decrement: take },
                },
              });
              if (result.count) remaining -= take;
            }
            if (inventory.length && remaining)
              throw new ConflictException(
                'Reconcile warehouse stock before approval',
              );
            const { shippingAddress, city, state, postalCode, country, phone } =
              address;
            const next = await tx.order.create({
              data: {
                orderNumber: 'R-' + r.number,
                userId: order.userId,
                orderType: 'REPLACEMENT',
                notes: 'Replacement for ' + order.orderNumber,
                orderStatus: 'PROCESSING',
                paymentStatus: 'NOT_REQUIRED',
                paymentMethod: 'NOT_REQUIRED',
                subtotal: 0,
                totalAmount: 0,
                orderItems: {
                  create: { productId, quantity: qty, price: 0, total: 0 },
                },
                shipment: {
                  create: {
                    shippingAddress,
                    city,
                    state,
                    postalCode,
                    country,
                    phone,
                  },
                },
              },
            });
            replacementId = next.id;
            status = 'APPROVED';
            message =
              'Your free replacement ' +
              next.orderNumber +
              ' is being prepared. No payment is needed.';
          }
        } else throw new ConflictException('Invalid action or missing reason');
        return tx.replacementRequest.update({
          where: { id },
          data: {
            status,
            replacementId,
            media: media ? { create: media } : undefined,
            history: { create: { actorId, status, message: message.trim() } },
          },
        });
      },
      { timeout: 30000 },
    );
  }
}
