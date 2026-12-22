import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'node:fs';
import * as path from 'node:path';
// pdfkit is a CommonJS module; use require() to avoid ESM/CJS interop issues
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PDFDocument = require('pdfkit') as typeof import('pdfkit');

export interface InvoiceLineItem {
  productName: string;
  sku?: string;
  quantity: number;
  unitPrice: number;
  discount?: number;
  tax?: number;
  total: number;
}

export interface InvoiceData {
  invoiceId: string;
  billNumber?: string;
  logoUrl?: string;
  name?: string;
  mobileNumber?: string;
  whatsappNumber?: string;
  address?: string;
  paymentMethod?: string;
  discount: number;
  tax: number;
  total: number;
  subtotal: number;
  notes?: string;
  items: InvoiceLineItem[];
  createdAt: Date;
}

function cleanText(value?: string | null): string {
  if (!value) return '';
  const trimmed = String(value).trim();
  if (
    !trimmed ||
    trimmed.toLowerCase() === 'null' ||
    trimmed.toLowerCase() === 'undefined'
  ) {
    return '';
  }
  return trimmed;
}

function formatAmount(value: number): string {
  return `Rs. ${Number(value || 0).toFixed(2)}`;
}

@Injectable()
export class InvoicePdfService {
  private readonly logger = new Logger(InvoicePdfService.name);
  private readonly logoBuffer: Buffer | null;

  constructor() {
    this.logoBuffer = this.loadLogoBuffer();
  }

  private loadLogoBuffer(): Buffer | null {
    const candidates = [
      path.resolve(__dirname, '..', '..', '..', 'assets', 'luuna-logo.png'),
      path.resolve(__dirname, '..', '..', 'assets', 'luuna-logo.png'),
      path.resolve(process.cwd(), 'dist', 'assets', 'luuna-logo.png'),
      path.resolve(process.cwd(), 'dist', 'src', 'assets', 'luuna-logo.png'),
      path.resolve(process.cwd(), 'src', 'assets', 'luuna-logo.png'),
    ];
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) {
          return fs.readFileSync(candidate);
        }
      } catch {
        // Ignore read failure and try next candidate
      }
    }
    return null;
  }

  /** Generate a PDF invoice and return the raw Buffer. */
  async generatePdf(data: InvoiceData): Promise<Buffer> {
    this.logger.log(`Generating PDF for invoice ${data.invoiceId}`);

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', margin: 50 });
      const chunks: Buffer[] = [];

      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      // ── Header ──────────────────────────────────────────────────
      if (this.logoBuffer) {
        doc.image(this.logoBuffer, 50, 46, { fit: [120, 34] });
        doc
          .fontSize(10)
          .font('Helvetica')
          .fillColor('#666666')
          .text('Tax Invoice', 50, 86);
      } else {
        doc
          .fontSize(22)
          .font('Helvetica-Bold')
          .fillColor('#140824')
          .text('LUUNA', 50, 50)
          .fontSize(10)
          .font('Helvetica')
          .fillColor('#666666')
          .text('Tax Invoice', 50, 78);
      }

      // Invoice details (top right)
      const labelRightX = 365;
      const valueRightX = 435;
      const valueRightWidth = 110;

      doc
        .fillColor('#000000')
        .font('Helvetica-Bold')
        .fontSize(9)
        .text('Invoice ID:', labelRightX, 50, { width: 65 })
        .font('Helvetica')
        .text(data.invoiceId.slice(0, 8).toUpperCase(), valueRightX, 50, {
          width: valueRightWidth,
          align: 'right',
        });

      const billNo = cleanText(data.billNumber);
      if (billNo) {
        doc
          .font('Helvetica-Bold')
          .text('Bill No:', labelRightX, 65, { width: 65 })
          .font('Helvetica')
          .text(billNo, valueRightX, 65, {
            width: valueRightWidth,
            align: 'right',
          });
      }

      doc
        .font('Helvetica-Bold')
        .text('Date:', labelRightX, 80, { width: 65 })
        .font('Helvetica')
        .text(
          data.createdAt.toLocaleDateString('en-IN', {
            day: '2-digit',
            month: 'short',
            year: 'numeric',
          }),
          valueRightX,
          80,
          { width: valueRightWidth, align: 'right' },
        );

      // ── Divider ─────────────────────────────────────────────────
      doc
        .moveTo(50, 108)
        .lineTo(545, 108)
        .strokeColor('#dddddd')
        .lineWidth(1)
        .stroke();

      // ── Customer Details ─────────────────────────────────────────
      let yPos = 122;
      doc
        .fillColor('#000000')
        .font('Helvetica-Bold')
        .fontSize(9)
        .text('BILL TO', 50, yPos);
      yPos += 14;

      const customerName = cleanText(data.name);
      if (customerName) {
        doc.font('Helvetica').fontSize(10).text(customerName, 50, yPos);
        yPos += 14;
      }
      const mobile = cleanText(data.mobileNumber);
      const whatsapp = cleanText(data.whatsappNumber);
      const contactNumber = mobile || whatsapp;
      if (contactNumber) {
        doc
          .fillColor('#555555')
          .fontSize(9)
          .text(
            `${mobile ? 'Mobile' : 'WhatsApp'}: ${contactNumber}`,
            50,
            yPos,
          );
        yPos += 13;
      }
      const address = cleanText(data.address);
      if (address) {
        doc
          .fillColor('#555555')
          .fontSize(9)
          .text(address, 50, yPos, { width: 240 });
        yPos += doc.heightOfString(address, { width: 240 }) + 4;
      }
      const paymentMethod = cleanText(data.paymentMethod);
      if (paymentMethod) {
        doc
          .fillColor('#555555')
          .fontSize(9)
          .text(`Payment: ${paymentMethod}`, 50, yPos);
        yPos += 14;
      }

      // ── Items Table ──────────────────────────────────────────────
      const tableTop = Math.max(yPos + 12, 192);
      const col = {
        item: { x: 56, width: 214 },
        qty: { x: 275, width: 40 },
        price: { x: 320, width: 72 },
        disc: { x: 397, width: 65 },
        total: { x: 467, width: 72 },
      };

      // Table header background
      doc.rect(50, tableTop, 495, 20).fillColor('#f0f0f0').fill();

      doc
        .fillColor('#333333')
        .font('Helvetica-Bold')
        .fontSize(8)
        .text('ITEM', col.item.x, tableTop + 6, {
          width: col.item.width,
          align: 'left',
        })
        .text('QTY', col.qty.x, tableTop + 6, {
          width: col.qty.width,
          align: 'center',
        })
        .text('UNIT PRICE', col.price.x, tableTop + 6, {
          width: col.price.width,
          align: 'right',
        })
        .text('DISCOUNT', col.disc.x, tableTop + 6, {
          width: col.disc.width,
          align: 'right',
        })
        .text('TOTAL', col.total.x, tableTop + 6, {
          width: col.total.width,
          align: 'right',
        });

      let rowY = tableTop + 26;
      doc.font('Helvetica').fontSize(9);

      data.items.forEach((item, index) => {
        const nameHeight = doc.heightOfString(item.productName, {
          width: col.item.width,
        });
        const rowHeight = Math.max(20, nameHeight + 8);

        if (index % 2 === 1) {
          doc
            .rect(50, rowY - 4, 495, rowHeight)
            .fillColor('#fafafa')
            .fill();
        }

        doc
          .fillColor('#000000')
          .text(item.productName, col.item.x, rowY, {
            width: col.item.width,
            align: 'left',
          })
          .text(String(item.quantity), col.qty.x, rowY, {
            width: col.qty.width,
            align: 'center',
          })
          .text(formatAmount(item.unitPrice), col.price.x, rowY, {
            width: col.price.width,
            align: 'right',
          })
          .text(
            item.discount && item.discount > 0
              ? formatAmount(item.discount)
              : '-',
            col.disc.x,
            rowY,
            { width: col.disc.width, align: 'right' },
          )
          .text(formatAmount(item.total), col.total.x, rowY, {
            width: col.total.width,
            align: 'right',
          });

        rowY += rowHeight;
      });

      // Table bottom line
      doc
        .moveTo(50, rowY + 2)
        .lineTo(545, rowY + 2)
        .strokeColor('#dddddd')
        .lineWidth(0.5)
        .stroke();

      // ── Totals ───────────────────────────────────────────────────
      let totalY = rowY + 14;
      const totalLabelX = 365;
      const totalLabelW = 95;
      const totalValX = col.total.x;
      const totalValW = col.total.width;

      const addTotalRow = (label: string, value: string, bold = false) => {
        doc
          .font(bold ? 'Helvetica-Bold' : 'Helvetica')
          .fontSize(9)
          .fillColor('#333333')
          .text(label, totalLabelX, totalY, {
            width: totalLabelW,
            align: 'right',
          })
          .text(value, totalValX, totalY, {
            width: totalValW,
            align: 'right',
          });
        totalY += 15;
      };

      addTotalRow('Subtotal:', formatAmount(data.subtotal));
      if (data.discount > 0) {
        addTotalRow('Discount:', `-${formatAmount(data.discount)}`);
      }
      if (data.tax > 0) {
        addTotalRow('Tax:', formatAmount(data.tax));
      }

      // Bold total divider
      doc
        .moveTo(totalLabelX, totalY)
        .lineTo(545, totalY)
        .strokeColor('#aaaaaa')
        .lineWidth(0.5)
        .stroke();
      totalY += 6;

      doc
        .font('Helvetica-Bold')
        .fontSize(10.5)
        .fillColor('#000000')
        .text('TOTAL:', totalLabelX, totalY, {
          width: totalLabelW,
          align: 'right',
        })
        .text(formatAmount(data.total), totalValX, totalY, {
          width: totalValW,
          align: 'right',
        });

      // ── Notes ────────────────────────────────────────────────────
      const notes = cleanText(data.notes);
      if (notes) {
        totalY += 30;
        doc
          .font('Helvetica-Bold')
          .fontSize(9)
          .fillColor('#333333')
          .text('Notes:', 50, totalY);
        doc
          .font('Helvetica')
          .fontSize(9)
          .fillColor('#555555')
          .text(notes, 50, totalY + 12, { width: 400 });
      }

      // ── Footer ───────────────────────────────────────────────────
      doc
        .fontSize(8)
        .fillColor('#999999')
        .text('Thank you for shopping with Luuna!', 50, 770, {
          align: 'center',
          width: 495,
        });

      doc.end();
    });
  }
}
