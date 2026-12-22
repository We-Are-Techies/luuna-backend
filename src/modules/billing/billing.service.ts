import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateBillDto, BillQueryDto } from './dto';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { Prisma } from '@prisma/client';

@Injectable()
export class BillingService {
  constructor(private readonly prisma: PrismaService) {}

  async create(dto: CreateBillDto) {
    const {
      billedBy,
      customerName,
      customerMobile,
      customerEmail,
      customerAddress,
      discountRate: billDiscountRate = 0,
      discount: billDiscount = 0,
      taxRate: billTaxRate = 0,
      tax: billTax = 0,
      paymentMethod = 'CASH',
      status = 'PAID',
      notes,
      items,
    } = dto;

    // Calculate totals from items
    let subtotal = 0;
    const billItemsData = items.map((item) => {
      const itemDiscount = item.discount ?? 0;
      const itemTax = item.tax ?? 0;
      const itemSubtotal = item.unitPrice * item.quantity;
      const itemTotal = itemSubtotal - itemDiscount + itemTax;
      subtotal += itemSubtotal;

      return {
        productId: item.productId ?? null,
        productName: item.productName,
        sku: item.sku ?? null,
        barcode: item.barcode ?? null,
        quantity: item.quantity,
        unitPrice: new Prisma.Decimal(item.unitPrice),
        discount: new Prisma.Decimal(itemDiscount),
        tax: new Prisma.Decimal(itemTax),
        total: new Prisma.Decimal(itemTotal),
      };
    });

    const totalAmount = subtotal - billDiscount + billTax;
    const billNumber = `BILL-${Date.now().toString().slice(-8)}`;

    let validBilledById: string | null = null;
    if (billedBy) {
      const userExists = await this.prisma.user.findFirst({
        where: {
          OR: [{ id: billedBy }, { email: billedBy }, { name: billedBy }],
        },
        select: { id: true },
      });
      validBilledById = userExists ? userExists.id : null;
    }

    return this.prisma.$transaction(async (tx) => {
      if (status !== 'CANCELLED') {
        const qtyByProduct = new Map<string, number>();
        for (const item of items) {
          if (!item.productId) continue;
          qtyByProduct.set(
            item.productId,
            (qtyByProduct.get(item.productId) ?? 0) + item.quantity,
          );
        }

        for (const [productId, requestedQty] of qtyByProduct.entries()) {
          const product = await tx.product.findUnique({
            where: { id: productId },
            select: {
              id: true,
              name: true,
              stock: true,
              availableStock: true,
            },
          });

          if (!product) {
            throw new NotFoundException(
              `Product with ID "${productId}" not found`,
            );
          }

          if (product.availableStock < requestedQty) {
            throw new BadRequestException(
              `Insufficient stock for "${product.name}". Available: ${product.availableStock}, requested: ${requestedQty}`,
            );
          }

          await tx.product.update({
            where: { id: productId },
            data: {
              stock: Math.max(0, product.stock - requestedQty),
              availableStock: Math.max(
                0,
                product.availableStock - requestedQty,
              ),
            },
          });

          const inventories = await tx.inventory.findMany({
            where: { productId },
            orderBy: { availableStock: 'desc' },
          });

          let remainingToDeduct = requestedQty;
          for (const inv of inventories) {
            if (remainingToDeduct <= 0) break;
            const deduct = Math.min(inv.availableStock, remainingToDeduct);
            if (deduct > 0) {
              await tx.inventory.update({
                where: { id: inv.id },
                data: {
                  totalStock: Math.max(0, inv.totalStock - deduct),
                  availableStock: Math.max(0, inv.availableStock - deduct),
                },
              });
              remainingToDeduct -= deduct;
            }
          }
        }
      }

      return tx.bill.create({
        data: {
          billNumber,
          billedBy: validBilledById,
          customerName: customerName ?? null,
          customerMobile: customerMobile ?? null,
          customerEmail: customerEmail ?? null,
          customerAddress: customerAddress ?? null,
          subtotal: new Prisma.Decimal(subtotal),
          discount: new Prisma.Decimal(billDiscount),
          discountRate: new Prisma.Decimal(billDiscountRate),
          tax: new Prisma.Decimal(billTax),
          taxRate: new Prisma.Decimal(billTaxRate),
          totalAmount: new Prisma.Decimal(totalAmount),
          paymentMethod,
          status,
          notes: notes ?? null,
          billItems: {
            create: billItemsData,
          },
        },
        include: {
          billItems: true,
          billedByUser: {
            select: { id: true, name: true, email: true },
          },
        },
      });
    });
  }

  async findAll(query: BillQueryDto, user?: JwtPayload) {
    const { page = 1, limit = 20, search, status, dateFrom, dateTo } = query;

    const skip = (Number(page) - 1) * Number(limit);

    const where: Prisma.BillWhereInput = {
      ...(user && user.role !== 'Admin' ? { billedBy: user.sub } : {}),
      ...(status ? { status } : {}),
      ...(dateFrom || dateTo
        ? {
            createdAt: {
              ...(dateFrom ? { gte: new Date(dateFrom) } : {}),
              ...(dateTo ? { lte: new Date(dateTo) } : {}),
            },
          }
        : {}),
      ...(search
        ? {
            OR: [
              { billNumber: { contains: search, mode: 'insensitive' } },
              { customerName: { contains: search, mode: 'insensitive' } },
              { customerMobile: { contains: search, mode: 'insensitive' } },
              { customerEmail: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [total, data] = await Promise.all([
      this.prisma.bill.count({ where }),
      this.prisma.bill.findMany({
        where,
        skip,
        take: Number(limit),
        orderBy: { createdAt: 'desc' },
        include: {
          billItems: true,
          billedByUser: {
            select: { id: true, name: true, email: true },
          },
        },
      }),
    ]);

    const totalPages = Math.ceil(total / Number(limit));
    return {
      data,
      meta: {
        total,
        page: Number(page),
        limit: Number(limit),
        totalPages,
        hasNextPage: Number(page) < totalPages,
        hasPreviousPage: Number(page) > 1,
      },
    };
  }

  async findOne(id: string, user?: JwtPayload) {
    const bill = await this.prisma.bill.findUnique({
      where: { id },
      include: {
        billItems: true,
        billedByUser: {
          select: { id: true, name: true, email: true },
        },
      },
    });
    if (!bill) {
      throw new NotFoundException(`Bill with ID "${id}" not found`);
    }
    if (user && user.role !== 'Admin' && bill.billedBy !== user.sub) {
      throw new ForbiddenException('Access denied.');
    }
    return bill;
  }

  async cancel(id: string, user?: JwtPayload) {
    const bill = await this.prisma.bill.findUnique({ where: { id } });
    if (!bill) {
      throw new NotFoundException(`Bill with ID "${id}" not found`);
    }
    if (user && user.role !== 'Admin' && bill.billedBy !== user.sub) {
      throw new ForbiddenException('Access denied.');
    }
    return this.prisma.bill.update({
      where: { id },
      data: { status: 'CANCELLED' },
      include: {
        billItems: true,
        billedByUser: {
          select: { id: true, name: true, email: true },
        },
      },
    });
  }
}
