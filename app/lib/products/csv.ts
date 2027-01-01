import { escapeCsvCell } from '@/lib/csv-export';

export interface CsvProductRow {
  barcode: string;
  name: string;
  category: string;
  unit: string;
  cost_price: number;
  sell_price: number;
  stock_qty: number;
  reorder_threshold: number;
  wholesale_min_qty?: number | null;
  wholesale_price?: number | null;
  is_consignment?: boolean;
  consignment_supplier_name?: string;
  consignment_cost_share?: number | null;
}

export interface CsvParseError {
  line: number;
  reason: string;
}

export interface CsvParseResult {
  rows: CsvProductRow[];
  errors: CsvParseError[];
}

export const MAX_CSV_IMPORT_ROWS = 2000;

export const PRODUCTS_CSV_TEMPLATE = [
  'barcode,name,category,unit,cost_price,sell_price,stock_qty,reorder_threshold,wholesale_min_qty,wholesale_price,is_consignment,consignment_supplier_name,consignment_cost_share',
  '899000100001,Kopi Hitam Sachet,Minuman,pcs,1200,2000,50,10,10,1800,Tidak,,',
  '899000100002,Air Mineral 600ml,Minuman,botol,2200,3500,48,12,,,Tidak,,',
].join('\n');

function parseBoolFlag(raw: string): boolean | undefined {
  const norm = raw.trim().toLowerCase();
  if (!norm) return undefined;
  if (['true', '1', 'ya', 'yes', 'y'].includes(norm)) return true;
  if (['false', '0', 'tidak', 'no', 'n'].includes(norm)) return false;
  return undefined;
}

function splitCsvLine(line: string, delimiter: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

/**
 * Parses a product catalog CSV string (comma or semicolon separated) into validated rows.
 *
 * @param text - Raw UTF-8 CSV file contents.
 * @returns Parsed product rows and per-line validation errors.
 * @example
 * const { rows, errors } = parseProductsCsv(PRODUCTS_CSV_TEMPLATE);
 */
export function parseProductsCsv(text: string): CsvParseResult {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawLines = normalized
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);

  if (rawLines.length < 2) {
    return {
      rows: [],
      errors: [{ line: 1, reason: 'File CSV harus memiliki baris header dan minimal 1 baris produk.' }],
    };
  }

  const headerLine = rawLines[0];
  const delimiter = headerLine.includes(';') && !headerLine.includes(',') ? ';' : ',';
  const headers = splitCsvLine(headerLine, delimiter).map(h => h.toLowerCase().replace(/[^a-z0-9_]/g, ''));

  const idx = {
    barcode: headers.findIndex(h => ['barcode', 'kode', 'sku'].includes(h)),
    name: headers.findIndex(h => ['name', 'nama', 'nama_produk', 'namabarang'].includes(h)),
    category: headers.findIndex(h => ['category', 'kategori'].includes(h)),
    unit: headers.findIndex(h => ['unit', 'satuan'].includes(h)),
    cost_price: headers.findIndex(h => ['cost_price', 'modal', 'harga_modal', 'hargamodal'].includes(h)),
    sell_price: headers.findIndex(h => ['sell_price', 'harga', 'harga_jual', 'hargajual'].includes(h)),
    stock_qty: headers.findIndex(h => ['stock_qty', 'stok', 'stock'].includes(h)),
    reorder_threshold: headers.findIndex(h => ['reorder_threshold', 'min_stok', 'batas_stok'].includes(h)),
    wholesale_min_qty: headers.findIndex(h => ['wholesale_min_qty', 'min_grosir', 'qty_grosir', 'grosir_min'].includes(h)),
    wholesale_price: headers.findIndex(h => ['wholesale_price', 'harga_grosir', 'grosir_harga', 'grosir'].includes(h)),
    is_consignment: headers.findIndex(h => ['is_consignment', 'konsinyasi', 'titipan'].includes(h)),
    consignment_supplier_name: headers.findIndex(h => ['consignment_supplier_name', 'pemasok_konsinyasi', 'supplier_konsinyasi', 'supplier', 'pemasok'].includes(h)),
    consignment_cost_share: headers.findIndex(h => ['consignment_cost_share', 'bagi_hasil_pemasok', 'harga_setor', 'modal_konsinyasi'].includes(h)),
  };

  if (idx.barcode === -1 || idx.name === -1 || idx.sell_price === -1) {
    return {
      rows: [],
      errors: [{ line: 1, reason: 'Header wajib memuat kolom: barcode, name, dan sell_price.' }],
    };
  }

  const rows: CsvProductRow[] = [];
  const errors: CsvParseError[] = [];
  const dataLines = rawLines.slice(1);

  if (dataLines.length > MAX_CSV_IMPORT_ROWS) {
    errors.push({ line: 1, reason: `Maksimal ${MAX_CSV_IMPORT_ROWS} produk per impor (hanya ${MAX_CSV_IMPORT_ROWS} baris pertama diproses).` });
  }

  for (let i = 0; i < Math.min(dataLines.length, MAX_CSV_IMPORT_ROWS); i++) {
    const lineNum = i + 2;
    const cols = splitCsvLine(dataLines[i], delimiter);

    const barcode = (cols[idx.barcode] || '').trim().slice(0, 64);
    const name = (cols[idx.name] || '').trim().slice(0, 150);
    const category = (idx.category >= 0 ? cols[idx.category] : '')?.trim().slice(0, 60) || 'Lainnya';
    const unit = (idx.unit >= 0 ? cols[idx.unit] : '')?.trim().slice(0, 30) || 'pcs';
    const sellPrice = Number((cols[idx.sell_price] || '').replace(/[^0-9.-]/g, ''));
    const costPriceRaw = idx.cost_price >= 0 ? cols[idx.cost_price] : '0';
    const costPrice = costPriceRaw ? Number(costPriceRaw.replace(/[^0-9.-]/g, '')) : 0;
    const stockRaw = idx.stock_qty >= 0 ? cols[idx.stock_qty] : '0';
    const stockQty = stockRaw ? Number(stockRaw.replace(/[^0-9.-]/g, '')) : 0;
    const reorderRaw = idx.reorder_threshold >= 0 ? cols[idx.reorder_threshold] : '5';
    const reorderThreshold = reorderRaw ? Number(reorderRaw.replace(/[^0-9.-]/g, '')) : 5;
    const wMinRaw = idx.wholesale_min_qty >= 0 ? (cols[idx.wholesale_min_qty] || '').trim() : '';
    const wPriceRaw = idx.wholesale_price >= 0 ? (cols[idx.wholesale_price] || '').trim() : '';
    const wholesaleMinQty = wMinRaw ? Number(wMinRaw.replace(/[^0-9.-]/g, '')) : NaN;
    const wholesalePrice = wPriceRaw ? Number(wPriceRaw.replace(/[^0-9.-]/g, '')) : NaN;
    const consignmentFlag = idx.is_consignment >= 0 ? parseBoolFlag(cols[idx.is_consignment] || '') : undefined;
    const supplierName =
      idx.consignment_supplier_name >= 0
        ? (cols[idx.consignment_supplier_name] || '').trim().slice(0, 120)
        : undefined;
    const costShareRaw = idx.consignment_cost_share >= 0 ? (cols[idx.consignment_cost_share] || '').trim() : '';
    const costShare = costShareRaw ? Number(costShareRaw.replace(/[^0-9.-]/g, '')) : NaN;

    if (!barcode) {
      errors.push({ line: lineNum, reason: 'Barcode kosong.' });
      continue;
    }
    if (!name) {
      errors.push({ line: lineNum, reason: 'Nama produk kosong.' });
      continue;
    }
    if (!Number.isFinite(sellPrice) || sellPrice <= 0) {
      errors.push({ line: lineNum, reason: 'Harga jual harus angka > 0.' });
      continue;
    }
    if (!Number.isFinite(costPrice) || costPrice < 0) {
      errors.push({ line: lineNum, reason: 'Harga modal harus angka >= 0.' });
      continue;
    }
    if (!Number.isFinite(stockQty) || stockQty < 0) {
      errors.push({ line: lineNum, reason: 'Stok harus angka >= 0.' });
      continue;
    }
    if (reorderRaw && (!Number.isFinite(reorderThreshold) || reorderThreshold < 0)) {
      errors.push({ line: lineNum, reason: 'Batas min stok tidak boleh negatif.' });
      continue;
    }
    if (wMinRaw && (!Number.isFinite(wholesaleMinQty) || wholesaleMinQty < 2 || !Number.isInteger(wholesaleMinQty))) {
      errors.push({ line: lineNum, reason: 'Minim grosir harus bilangan bulat >= 2 (tidak boleh negatif).' });
      continue;
    }
    if (wPriceRaw && (!Number.isFinite(wholesalePrice) || wholesalePrice <= 0)) {
      errors.push({ line: lineNum, reason: 'Harga grosir harus angka > 0 (tidak boleh negatif).' });
      continue;
    }
    if (costShareRaw && (!Number.isFinite(costShare) || costShare < 0)) {
      errors.push({ line: lineNum, reason: 'Setoran konsinyasi tidak boleh negatif.' });
      continue;
    }

    rows.push({
      barcode,
      name,
      category,
      unit,
      cost_price: Math.round(costPrice),
      sell_price: Math.round(sellPrice),
      stock_qty: Math.round(stockQty),
      reorder_threshold: reorderRaw ? Math.round(reorderThreshold) : 5,
      ...(Number.isFinite(wholesaleMinQty) && wholesaleMinQty >= 2 && Number.isFinite(wholesalePrice) && wholesalePrice > 0
        ? {
            wholesale_min_qty: Math.round(wholesaleMinQty),
            wholesale_price: Math.round(wholesalePrice),
          }
        : {}),
      ...(consignmentFlag !== undefined ? { is_consignment: consignmentFlag } : {}),
      ...(supplierName ? { consignment_supplier_name: supplierName } : {}),
      ...(Number.isFinite(costShare) && costShare >= 0 ? { consignment_cost_share: Math.round(costShare) } : {}),
    });
  }

  return { rows, errors };
}

/**
 * Serializes product catalog rows into an RFC 4180 + Excel formula-safe CSV string.
 *
 * @param products - Array of products from catalog state.
 * @returns Complete CSV document string with header row.
 */
export function exportProductsToCsv(
  products: Array<{
    barcode: string;
    name: string;
    category: string;
    unit: string;
    cost_price: string | number;
    sell_price: string | number;
    stock_qty: string | number;
    reorder_threshold: string | number;
  }>
): string {
  const header = 'barcode,name,category,unit,cost_price,sell_price,stock_qty,reorder_threshold';
  const lines = products.map(p =>
    [
      escapeCsvCell(p.barcode),
      escapeCsvCell(p.name),
      escapeCsvCell(p.category),
      escapeCsvCell(p.unit),
      escapeCsvCell(Number(p.cost_price) || 0),
      escapeCsvCell(Number(p.sell_price) || 0),
      escapeCsvCell(Number(p.stock_qty) || 0),
      escapeCsvCell(Number(p.reorder_threshold) || 0),
    ].join(',')
  );
  return [header, ...lines].join('\n');
}
