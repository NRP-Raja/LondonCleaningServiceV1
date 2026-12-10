import * as XLSX from 'xlsx';
import { AppError } from '../middleware/validate.js';

function normalizeFormat(format = 'xlsx') {
  const fmt = String(format || 'xlsx').trim().toLowerCase();
  if (fmt !== 'csv' && fmt !== 'xlsx') {
    throw new AppError(
      400,
      'INVALID_EXPORT_FORMAT',
      'Export format must be either "csv" or "xlsx".'
    );
  }
  return fmt;
}

function penceToPoundsNumber(pence) {
  const num = Number(pence || 0);
  if (!Number.isFinite(num)) return 0;
  return Number((num / 100).toFixed(2));
}

function applyCurrencyFormatting(worksheet, rowCount, currencyColIndices) {
  for (let r = 1; r <= rowCount; r++) {
    for (const c of currencyColIndices) {
      const addr = XLSX.utils.encode_cell({ r, c });
      if (worksheet[addr] && typeof worksheet[addr].v === 'number') {
        worksheet[addr].z = '0.00';
      }
    }
  }
}

function buildFileResponse(workbook, primarySheet, sheetName, filenameBase, format) {
  const fmt = normalizeFormat(format);
  const dateStamp = new Date().toISOString().slice(0, 10);
  const filename = `${filenameBase}-${dateStamp}.${fmt}`;

  if (fmt === 'csv') {
    const csvText = XLSX.utils.sheet_to_csv(primarySheet);
    return {
      buffer: Buffer.from(csvText, 'utf8'),
      contentType: 'text/csv; charset=utf-8',
      filename
    };
  }

  const buffer = XLSX.write(workbook, {
    type: 'buffer',
    bookType: 'xlsx'
  });

  return {
    buffer: Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer),
    contentType:
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    filename
  };
}

export function buildBookingsExport({ bookings = [], format = 'xlsx' } = {}) {
  const fmt = normalizeFormat(format);

  const headers = [
    'Reference',
    'Date',
    'Time',
    'Status',
    'Service',
    'Customer',
    'Email',
    'Postcode',
    'Address',
    'Cleaner',
    'Subtotal (£)',
    'VAT (£)',
    'Total (£)',
    'Payment Status',
    'Refunded (£)'
  ];

  const rows = bookings.map((b) => {
    const customerName =
      b.customer_name || b.registered_customer_name || b.guest_name || '';
    const customerEmail =
      b.customer_email || b.registered_customer_email || b.guest_email || '';
    const address = [b.address_line1, b.address_line2, b.city]
      .filter((part) => part && String(part).trim())
      .join(', ');

    return [
      b.reference_code || '',
      b.scheduled_date || '',
      b.scheduled_time || '',
      b.status || '',
      b.service_name || b.service_slug || '',
      customerName,
      customerEmail,
      b.postcode || '',
      address,
      b.cleaner_name || 'Unassigned',
      penceToPoundsNumber(b.subtotal_pence),
      penceToPoundsNumber(b.vat_pence),
      penceToPoundsNumber(b.total_price_pence),
      b.payment_status || 'pending',
      penceToPoundsNumber(b.refunded_amount_pence)
    ];
  });

  const worksheet = XLSX.utils.aoa_to_sheet([headers, ...rows]);
  applyCurrencyFormatting(worksheet, rows.length, [10, 11, 12, 14]);
  worksheet['!cols'] = [
    { wch: 16 },
    { wch: 12 },
    { wch: 8 },
    { wch: 14 },
    { wch: 20 },
    { wch: 20 },
    { wch: 28 },
    { wch: 11 },
    { wch: 36 },
    { wch: 18 },
    { wch: 13 },
    { wch: 11 },
    { wch: 12 },
    { wch: 18 },
    { wch: 13 }
  ];

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Bookings');

  return buildFileResponse(
    workbook,
    worksheet,
    'Bookings',
    'thames-mayfair-bookings',
    fmt
  );
}

export function buildFinancialsExport({
  payments = [],
  summary = {},
  format = 'xlsx'
} = {}) {
  const fmt = normalizeFormat(format);

  const headers = [
    'Payment ID',
    'Booking Ref',
    'Customer',
    'Service',
    'Amount (£)',
    'Refunded (£)',
    'Net (£)',
    'Currency',
    'Status',
    'Card',
    'Refund Reason',
    'Created At'
  ];

  const rows = payments.map((p) => {
    const amountPence = Number(p.amount_pence || 0);
    const refundedPence = Number(p.refunded_amount_pence || 0);
    const netPence = amountPence - refundedPence;
    const customerName =
      p.customer_name || p.registered_customer_name || p.guest_name || '';
    const cardLabel = [
      p.card_brand || '',
      p.card_last4 ? `**** ${p.card_last4}` : ''
    ]
      .filter(Boolean)
      .join(' ');

    return [
      p.provider_payment_id || String(p.id || ''),
      p.reference_code || '',
      customerName,
      p.service_name || '',
      penceToPoundsNumber(amountPence),
      penceToPoundsNumber(refundedPence),
      penceToPoundsNumber(netPence),
      p.currency || 'GBP',
      p.status || '',
      cardLabel,
      p.refund_reason || '',
      p.created_at || ''
    ];
  });

  const worksheet = XLSX.utils.aoa_to_sheet([headers, ...rows]);
  applyCurrencyFormatting(worksheet, rows.length, [4, 5, 6]);
  worksheet['!cols'] = [
    { wch: 28 },
    { wch: 16 },
    { wch: 22 },
    { wch: 20 },
    { wch: 13 },
    { wch: 13 },
    { wch: 13 },
    { wch: 10 },
    { wch: 18 },
    { wch: 18 },
    { wch: 30 },
    { wch: 22 }
  ];

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Financials');

  if (fmt === 'xlsx') {
    const summaryRows = [
      ['Metric', 'Value'],
      ['Gross Revenue (£)', penceToPoundsNumber(summary.grossRevenuePence)],
      ['Total Refunded (£)', penceToPoundsNumber(summary.totalRefundedPence)],
      ['Net Revenue (£)', penceToPoundsNumber(summary.netRevenuePence)],
      ['Payment Count', Number(summary.paymentCount ?? payments.length)],
      ['Refund Count', Number(summary.refundCount ?? 0)],
      ['Generated At', new Date().toISOString()]
    ];
    const summarySheet = XLSX.utils.aoa_to_sheet(summaryRows);
    for (let r = 1; r <= 3; r++) {
      const addr = XLSX.utils.encode_cell({ r, c: 1 });
      if (summarySheet[addr] && typeof summarySheet[addr].v === 'number') {
        summarySheet[addr].z = '0.00';
      }
    }
    summarySheet['!cols'] = [{ wch: 24 }, { wch: 26 }];
    XLSX.utils.book_append_sheet(workbook, summarySheet, 'Summary');
  }

  return buildFileResponse(
    workbook,
    worksheet,
    'Financials',
    'thames-mayfair-financials',
    fmt
  );
}
