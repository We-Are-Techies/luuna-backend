import { Injectable, Logger } from '@nestjs/common';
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
  logoUrl?: string;
}

@Injectable()
export class InvoicePdfService {
  private readonly logger = new Logger(InvoicePdfService.name);
  private cachedLogo: { url: string; buffer: Buffer } | null = null;

  private formatMoney(value: number): string {
    return `Rs. ${Number(value).toFixed(2)}`;
  }

  private async loadLogoBuffer(url?: string): Promise<Buffer | null> {
    if (!url) return null;
    if (this.cachedLogo?.url === url) {
      return this.cachedLogo.buffer;
    }
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      const response = await fetch(url, { signal: controller.signal });
      clearTimeout(timeout);
      if (!response.ok) return null;
      const arrayBuffer = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      this.cachedLogo = { url, buffer };
      return buffer;
    } catch (err) {
      this.logger.warn(
        `Could not load invoice logo from ${url}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  private drawLogo(doc: PDFKit.PDFDocument, logoBuffer: Buffer | null) {
    if (logoBuffer && logoBuffer.length > 24) {
      const isPng =
        logoBuffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
      if (isPng) {
        const width = logoBuffer.readUInt32BE(16);
        const height = logoBuffer.readUInt32BE(20);
        // Luuna Logo-02.png is square with transparent top/bottom padding; crop vertically to match the receipt header.
        if (width > 0 && width === height) {
          const boxWidth = 110;
          const boxHeight = 42;
          doc.save();
          doc.rect(50, 38, boxWidth, boxHeight).clip();
          doc.image(logoBuffer, 50, 38 - (boxWidth - boxHeight) / 2, {
            width: boxWidth,
          });
          doc.restore();
          return;
        }
      }
      doc.image(logoBuffer, 50, 38, { fit: [120, 42] });
      return;
    }

    doc
      .fillColor('#111827')
      .fontSize(22)
      .font('Helvetica-Bold')
      .text('LUUNA', 50, 44);
  }

  /** Generate a PDF invoice and return the raw Buffer. */
  async generatePdf(data: InvoiceData): Promise<Buffer> {
    this.logger.log(`Generating PDF for invoice ${data.invoiceId}`);
    const logoBuffer = await this.loadLogoBuffer(data.logoUrl);

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', margin: 50 });
      const chunks: Buffer[] = [];

      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      // ── Header ──────────────────────────────────────────────────
      this.drawLogo(doc, logoBuffer);
      doc
        .fontSize(10)
        .font('Helvetica')
        .fillColor('#6b7280')
        .text('Tax Invoice', 50, 84);

      // Invoice details (top right)
      const metaLabelX = 350;
      const metaValueX = 415;
      const metaValueWidth = 130;

      doc
        .fillColor('#374151')
        .font('Helvetica-Bold')
        .fontSize(9.5)
        .text('Invoice ID:', metaLabelX, 46)
        .font('Helvetica')
        .fillColor('#111827')
        .text(data.invoiceId.slice(0, 8).toUpperCase(), metaValueX, 46, {
          width: metaValueWidth,
          align: 'right',
        });

      if (data.billNumber) {
        doc
          .fillColor('#374151')
          .font('Helvetica-Bold')
          .text('Bill No:', metaLabelX, 62)
          .font('Helvetica')
          .fillColor('#111827')
          .text(data.billNumber, metaValueX, 62, {
            width: metaValueWidth,
            align: 'right',
          });
      }

      doc
        .fillColor('#374151')
        .font('Helvetica-Bold')
        .text('Date:', metaLabelX, 78)
        .font('Helvetica')
        .fillColor('#111827')
        .text(
          data.createdAt.toLocaleDateString('en-IN', {
            day: '2-digit',
            month: 'short',
            year: 'numeric',
          }),
          metaValueX,
          78,
          { width: metaValueWidth, align: 'right' },
        );

      // ── Divider ─────────────────────────────────────────────────
      doc
        .moveTo(50, 108)
        .lineTo(545, 108)
        .strokeColor('#e5e7eb')
        .lineWidth(1)
        .stroke();

      // ── Customer Details ─────────────────────────────────────────
      let yPos = 122;
      doc
        .fillColor('#6b7280')
        .font('Helvetica-Bold')
        .fontSize(8.5)
        .text('BILL TO', 50, yPos);
      yPos += 14;

      if (data.name) {
        doc
          .fillColor('#111827')
          .font('Helvetica-Bold')
          .fontSize(10.5)
          .text(data.name, 50, yPos);
        yPos += 15;
      }
      const contactNumber = data.mobileNumber ?? data.whatsappNumber;
      if (contactNumber) {
        doc
          .fillColor('#4b5563')
          .font('Helvetica')
          .fontSize(9)
          .text(`Mobile: ${contactNumber}`, 50, yPos);
        yPos += 13;
      }
      if (data.address) {
        doc
          .fillColor('#4b5563')
          .font('Helvetica')
          .fontSize(9)
          .text(data.address, 50, yPos, { width: 260 });
        yPos += doc.heightOfString(data.address, { width: 260 }) + 4;
      }
      if (data.paymentMethod) {
        doc
          .fillColor('#4b5563')
          .font('Helvetica')
          .fontSize(9)
          .text(`Payment: ${data.paymentMethod}`, 50, yPos);
        yPos += 14;
      }

      // ── Items Table ──────────────────────────────────────────────
      const tableTop = Math.max(yPos + 12, 195);
      const cols = {
        item: { x: 56, width: 222 },
        qty: { x: 282, width: 42 },
        price: { x: 328, width: 72 },
        disc: { x: 404, width: 64 },
        total: { x: 472, width: 68 },
      };

      const drawTableHeader = (headerY: number) => {
        doc.rect(50, headerY, 495, 22).fillColor('#f3f4f6').fill();

        doc
          .fillColor('#374151')
          .font('Helvetica-Bold')
          .fontSize(8)
          .text('ITEM', cols.item.x, headerY + 7, { width: cols.item.width })
          .text('QTY', cols.qty.x, headerY + 7, {
            width: cols.qty.width,
            align: 'center',
          })
          .text('UNIT PRICE', cols.price.x, headerY + 7, {
            width: cols.price.width,
            align: 'right',
          })
          .text('DISCOUNT', cols.disc.x, headerY + 7, {
            width: cols.disc.width,
            align: 'right',
          })
          .text('TOTAL', cols.total.x, headerY + 7, {
            width: cols.total.width,
            align: 'right',
          });
      };

      drawTableHeader(tableTop);

      let rowY = tableTop + 24;
      doc.font('Helvetica').fontSize(9);

      for (const [index, item] of data.items.entries()) {
        const itemLabel = item.sku
          ? `${item.productName}\nSKU: ${item.sku}`
          : item.productName;
        const textHeight = doc.heightOfString(itemLabel, {
          width: cols.item.width,
        });
        const rowHeight = Math.max(24, textHeight + 10);

        if (rowY + rowHeight > 740) {
          doc.addPage();
          drawTableHeader(50);
          rowY = 74;
        }

        // Alternate row shading
        if (index % 2 === 1) {
          doc.rect(50, rowY, 495, rowHeight).fillColor('#f9fafb').fill();
        }

        const textY = rowY + 5;
        doc
          .fillColor('#111827')
          .font('Helvetica')
          .fontSize(9)
          .text(itemLabel, cols.item.x, textY, { width: cols.item.width })
          .text(String(item.quantity), cols.qty.x, textY, {
            width: cols.qty.width,
            align: 'center',
          })
          .text(this.formatMoney(item.unitPrice), cols.price.x, textY, {
            width: cols.price.width,
            align: 'right',
          })
          .text(
            item.discount ? this.formatMoney(item.discount) : '-',
            cols.disc.x,
            textY,
            { width: cols.disc.width, align: 'right' },
          )
          .font('Helvetica-Bold')
          .text(this.formatMoney(item.total), cols.total.x, textY, {
            width: cols.total.width,
            align: 'right',
          });

        doc
          .moveTo(50, rowY + rowHeight)
          .lineTo(545, rowY + rowHeight)
          .strokeColor('#f3f4f6')
          .lineWidth(0.5)
          .stroke();

        rowY += rowHeight;
      }

      // Table bottom line
      doc
        .moveTo(50, rowY)
        .lineTo(545, rowY)
        .strokeColor('#d1d5db')
        .lineWidth(0.75)
        .stroke();

      // ── Totals ───────────────────────────────────────────────────
      let totalY = rowY + 16;
      if (totalY > 700) {
        doc.addPage();
        totalY = 50;
      }
      const labelX = 365;
      const labelWidth = 90;
      const valueX = 460;
      const valueWidth = 80;

      const addTotalRow = (label: string, value: string, color = '#374151') => {
        doc
          .font('Helvetica')
          .fontSize(9.5)
          .fillColor(color)
          .text(label, labelX, totalY, { width: labelWidth })
          .text(value, valueX, totalY, { width: valueWidth, align: 'right' });
        totalY += 16;
      };

      addTotalRow('Subtotal:', this.formatMoney(data.subtotal));
      if (data.discount > 0) {
        addTotalRow(
          'Discount:',
          `-${this.formatMoney(data.discount)}`,
          '#059669',
        );
      }
      if (data.tax > 0) {
        addTotalRow('Tax:', this.formatMoney(data.tax));
      }

      // Bold total divider
      doc
        .moveTo(labelX, totalY + 2)
        .lineTo(545, totalY + 2)
        .strokeColor('#9ca3af')
        .lineWidth(0.75)
        .stroke();
      totalY += 8;

      doc
        .font('Helvetica-Bold')
        .fontSize(11)
        .fillColor('#111827')
        .text('TOTAL:', labelX, totalY, { width: labelWidth })
        .text(this.formatMoney(data.total), valueX, totalY, {
          width: valueWidth,
          align: 'right',
        });

      // ── Notes ────────────────────────────────────────────────────
      if (data.notes) {
        totalY += 32;
        doc
          .font('Helvetica-Bold')
          .fontSize(9)
          .fillColor('#374151')
          .text('Notes:', 50, totalY);
        doc
          .font('Helvetica')
          .fontSize(9)
          .fillColor('#4b5563')
          .text(data.notes, 50, totalY + 13, { width: 420 });
      }

      // ── Footer ───────────────────────────────────────────────────
      doc
        .font('Helvetica')
        .fontSize(8.5)
        .fillColor('#9ca3af')
        .text('Thank you for shopping with Luuna!', 50, 765, {
          align: 'center',
          width: 495,
        });

      doc.end();
    });
  }
}
