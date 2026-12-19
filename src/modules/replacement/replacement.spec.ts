import { ProductService } from '../product/product.service';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaService } from '../../prisma/prisma.service';
import { ReplacementService } from './replacement.service';
import { OrderService } from '../order/order.service';
import { ConfigService } from '@nestjs/config';
import { eligible, evidence } from './policy';
import { EmailService } from '../email/email.service';
import { ReplacementMail, replacementEmail } from './replacement-mail';
import { randomUUID } from 'node:crypto';

const photo = { buffer: Buffer.from('89504e470d0a1a0a', 'hex') };
it('enforces exactly 72 hours from delivery', () => {
  const delivery = new Date(0);
  expect(eligible(delivery, 259199999)).toBe(true);
  expect(eligible(delivery, 259200000)).toBe(false);
  expect(eligible(delivery, -1)).toBe(false);
  expect(eligible(null)).toBe(false);
});
it('rejects missing photos and unsupported evidence', () => {
  expect(() => evidence([])).toThrow();
  expect(() => evidence([{ buffer: Buffer.from('bad') }])).toThrow();
  expect(() => evidence(Array.from({ length: 6 }, () => photo))).toThrow();
});
it('escapes customer and reviewer content in email', () => {
  const mail = replacementEmail(
    '<name>',
    'REP',
    'ORD',
    '<item>',
    'REJECTED',
    '<reason>',
    'https://luuna.in',
  );
  expect(mail.html).toContain('&lt;reason&gt;');
  expect(mail.html).not.toContain('<name>');
});

// Run only against a disposable local PostgreSQL socket with the schema applied.
const socket = process.env.LUUNA_REPLACEMENT_TEST_SOCKET;
(socket?.startsWith('/tmp/luuna-claims.') ? it : it.skip)(
  'serializes claims and approvals, deducts once and completes on delivery',
  async () => {
    const client = new PrismaClient({
      adapter: new PrismaPg({
        host: socket,
        port: 55479,
        database: process.env.LUUNA_REPLACEMENT_TEST_DB || 'postgres',
        user: process.env.USER,
      }),
    });
    const db = client as PrismaService;
    const service = new ReplacementService(db);
    const key = randomUUID();
    try {
      const product = await db.product.create({
        data: {
          sku: key,
          name: key,
          slug: key,
          basePrice: 10,
          finalPrice: 10,
          status: { create: { status: 'active', slug: key } },
          inventories: { create: { totalStock: 50 } },
        },
      });
      const original = await db.order.create({
        data: {
          orderNumber: key,
          user: { create: { email: key + '@example.org', password: 'test' } },
          subtotal: 10,
          totalAmount: 10,
          paymentMethod: 'RAZORPAY',
          paymentStatus: 'PAID',
          orderStatus: 'DELIVERED',
          orderItems: {
            create: {
              productId: product.id,
              quantity: 1,
              price: 10,
              total: 10,
            },
          },
          shipment: {
            create: {
              shipmentStatus: 'DELIVERED',
              deliveredDate: new Date(),
              shippingAddress: 'Home',
              city: 'City',
              state: 'State',
              country: 'IN',
              postalCode: '123456',
              phone: '123',
            },
          },
        },
        include: { orderItems: true },
      });
      const submit = () =>
        service.submit(
          original.userId,
          original.orderItems[0].id,
          1,
          'DAMAGED_PRODUCT',
          '',
          [photo],
        );
      const denied = await submit();
      await service.change(
        denied.id,
        'admin',
        'request-evidence',
        'One more photo please',
      );
      await expect(
        service.change(denied.id, 'unrelated', 'evidence', '', [photo]),
      ).rejects.toThrow();
      await service.change(denied.id, original.userId, 'evidence', '', [photo]);
      await service.change(denied.id, 'admin', 'reject', 'Wrong item shown');
      expect(
        (
          await db.inventory.findFirstOrThrow({
            where: { productId: product.id },
          })
        ).totalStock,
      ).toBe(50);
      const results = await Promise.allSettled([submit(), submit()]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const [claim] = await service.list(original.userId);
      const approve = () => service.change(claim.id, 'admin', 'approve', '');
      await db.inventory.updateMany({
        where: { productId: product.id },
        data: { totalStock: 0 },
      });
      expect((await approve()).status).toBe('AWAITING_STOCK');
      await db.inventory.updateMany({
        where: { productId: product.id },
        data: { totalStock: 50 },
      });
      const approvals = await Promise.allSettled([approve(), approve()]);
      expect(approvals.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const [updated] = await service.list(original.userId);
      expect(updated.item.product.availableStock).toBe(49);
      expect(
        (
          await db.inventory.findFirstOrThrow({
            where: { productId: product.id },
          })
        ).totalStock,
      ).toBe(49);
      const id = updated.replacement!.id;
      const next = await db.order.findUniqueOrThrow({ where: { id } });
      expect(Number(next.totalAmount)).toBe(0);
      expect(next.paymentStatus).toBe('NOT_REQUIRED');
      const orders = new OrderService(db, new ConfigService());
      await orders.update(id, { orderStatus: 'SHIPPED' });
      await orders.update(id, { shipmentStatus: 'IN_TRANSIT' });
      expect(
        (await service.list(original.userId))[0].history.filter(
          (h) => h.status === 'SHIPPED',
        ),
      ).toHaveLength(1);
      await orders.update(id, { shipmentStatus: 'DELIVERED' });
      expect((await service.list(original.userId))[0].status).toBe('COMPLETED');
      const inventory = await db.inventory.findFirstOrThrow({
        where: { productId: product.id },
      });
      expect(inventory.totalStock).toBe(49);
      const products = new ProductService(db, {} as never, {} as never);
      const dto = {
        requestId: randomUUID(),
        inventoryId: inventory.id,
        type: 'PURCHASE' as const,
        quantity: 3,
      };
      const adjust = () =>
        products.updateInventory(product.id, dto, original.userId);
      const resultsStock = await Promise.all([adjust(), adjust()]);
      expect(resultsStock.map((x) => x.newStock)).toEqual([52, 52]);
      const pending = () =>
        db.order.create({
          data: {
            orderNumber: randomUUID(),
            userId: original.userId,
            subtotal: 10,
            totalAmount: 10,
            paymentMethod: 'RAZORPAY',
            orderItems: {
              create: {
                productId: product.id,
                quantity: 40,
                price: 10,
                total: 400,
              },
            },
          },
        });
      const first = await pending();
      await expect(pending()).rejects.toThrow();
      await expect(
        products.updateInventory(
          product.id,
          {
            ...dto,
            requestId: randomUUID(),
            type: 'PURCHASE_RETURN',
            quantity: 13,
          },
          original.userId,
        ),
      ).rejects.toThrow();
      await db.order.update({
        where: { id: first.id },
        data: { orderStatus: 'CANCELLED' },
      });
      const second = await pending();
      for (const orderStatus of ['SHIPPED', 'DELIVERED'] as const)
        await db.order.update({
          where: { id: second.id },
          data: { orderStatus },
        });
      expect(
        await db.inventory.findUnique({ where: { id: inventory.id } }),
      ).toMatchObject({ totalStock: 12, reservedStock: 0 });
      await products.updateInventory(
        product.id,
        { ...dto, requestId: randomUUID(), type: 'PURCHASE_RETURN' },
        original.userId,
      );
      expect(
        (await products.getMonthlyStockReport()).find(
          (p) => p.id === product.id,
        ),
      ).toMatchObject({ purchases: 3, returns: 3, balanceStock: 9 });
      const sendPaymentEmail = jest
        .fn<Promise<void>, [string, { subject: string }]>()
        .mockResolvedValue(undefined);
      const mail = new ReplacementMail(
        db,
        { sendPaymentEmail } as unknown as EmailService,
        new ConfigService(),
      );
      await mail.flush();
      for (const title of [
        'Replacement approved',
        'Replacement declined',
        'Replacement shipped',
        'Replacement delivered',
      ]) {
        expect(
          sendPaymentEmail.mock.calls.some(
            ([to, mail]) =>
              to === key + '@example.org' && mail.subject.includes(title),
          ),
        ).toBe(true);
      }
      sendPaymentEmail.mockClear();
      await mail.flush();
      expect(sendPaymentEmail).not.toHaveBeenCalled();
    } finally {
      await client.$disconnect();
    }
  },
  30000,
);
