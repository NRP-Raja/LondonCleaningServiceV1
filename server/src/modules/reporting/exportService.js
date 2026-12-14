import ExcelJS from 'exceljs';
import { AppError } from '../../middleware/validate.js';
import { formatLondonDate } from '../../utils/londonTime.js';

const FORMULA_INJECTION_REGEX = /^[=+\-@\t\r]/;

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

export function sanitizeSpreadsheetCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  const str = String(value);
  if (FORMULA_INJECTION_REGEX.test(str)) {
    return `'${str}`;
  }
  return str;
}

function escapeCsvField(rawValue, { isCurrency = false } = {}) {
  const safeValue = sanitizeSpreadsheetCell(rawValue);
  let text;
  if (typeof safeValue === 'number') {
    text = isCurrency ? safeValue.toFixed(2) : String(safeValue);
  } else {
    text = String(safeValue);
  }

  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function serializeToCsv(headers, rows, currencyColSet = new Set()) {
  const lines = [
    headers.map((header) => escapeCsvField(header)).join(',')
  ];

  for (const row of rows) {
    lines.push(
      row
        .map((cell, idx) =>
          escapeCsvField(cell, { isCurrency: currencyColSet.has(idx) })
        )
        .join(',')
    );
  }

  return lines.join('\r\n');
}

function populateWorksheet(
  workbook,
  sheetName,
  headers,
  rows,
  colWidths = [],
  currencyColIndices = []
) {
  const sheet = workbook.addWorksheet(sheetName);
  if (colWidths.length > 0) {
    sheet.columns = colWidths.map((width) => ({ width }));
  }

  sheet.addRow(headers.map((header) => sanitizeSpreadsheetCell(header)));

  for (const row of rows) {
    const addedRow = sheet.addRow(row.map((cell) => sanitizeSpreadsheetCell(cell)));
    for (const colIdx of currencyColIndices) {
      const cell = addedRow.getCell(colIdx + 1);
      if (typeof cell.value === 'number') {
        cell.numFmt = '0.00';
      }
    }
  }

  return sheet;
}

async function buildFileResponse({
  headers,
  rows,
  currencyColIndices = [],
  buildWorkbook,
  filenameBase,
  format
}) {
  const fmt = normalizeFormat(format);
  const dateStamp = formatLondonDate();
  const filename = `${filenameBase}-${dateStamp}.${fmt}`;

  if (fmt === 'csv') {
    const csvText = serializeToCsv(
      headers,
      rows,
      new Set(currencyColIndices)
    );
    return {
      buffer: Buffer.from(csvText, 'utf8'),
      contentType: 'text/csv; charset=utf-8',
      filename
    };
  }

  const workbook = buildWorkbook();
  const rawBuffer = await workbook.xlsx.writeBuffer();

  return {
    buffer: Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer),
    contentType:
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    filename
  };
}

export async function buildBookingsExport({
  bookings = [],
  format = 'xlsx'
} = {}) {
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

  const colWidths = [16, 12, 8, 14, 20, 20, 28, 11, 36, 18, 13, 11, 12, 18, 13];
  const currencyColIndices = [10, 11, 12, 14];

  return buildFileResponse({
    headers,
    rows,
    currencyColIndices,
    filenameBase: 'thames-mayfair-bookings',
    format: fmt,
    buildWorkbook: () => {
      const workbook = new ExcelJS.Workbook();
      populateWorksheet(
        workbook,
        'Bookings',
        headers,
        rows,
        colWidths,
        currencyColIndices
      );
      return workbook;
    }
  });
}

export async function buildFinancialsExport({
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

  const colWidths = [28, 16, 22, 20, 13, 13, 13, 10, 18, 18, 30, 22];
  const currencyColIndices = [4, 5, 6];

  return buildFileResponse({
    headers,
    rows,
    currencyColIndices,
    filenameBase: 'thames-mayfair-financials',
    format: fmt,
    buildWorkbook: () => {
      const workbook = new ExcelJS.Workbook();
      populateWorksheet(
        workbook,
        'Financials',
        headers,
        rows,
        colWidths,
        currencyColIndices
      );

      const summarySheet = workbook.addWorksheet('Summary');
      summarySheet.columns = [{ width: 24 }, { width: 26 }];
      summarySheet.addRow(['Metric', 'Value']);

      const summaryRows = [
        ['Gross Revenue (£)', penceToPoundsNumber(summary.grossRevenuePence)],
        ['Total Refunded (£)', penceToPoundsNumber(summary.totalRefundedPence)],
        ['Net Revenue (£)', penceToPoundsNumber(summary.netRevenuePence)],
        ['Payment Count', Number(summary.paymentCount ?? payments.length)],
        ['Refund Count', Number(summary.refundCount ?? 0)],
        ['Generated At', new Date().toISOString()]
      ];

      summaryRows.forEach((summaryRow, idx) => {
        const addedRow = summarySheet.addRow(
          summaryRow.map((cell) => sanitizeSpreadsheetCell(cell))
        );
        if (idx < 3) {
          const valueCell = addedRow.getCell(2);
          if (typeof valueCell.value === 'number') {
            valueCell.numFmt = '0.00';
          }
        }
      });

      return workbook;
    }
  });
}
