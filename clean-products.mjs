#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

function normalizeText(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/\u00A0/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function parsePrice(rawValue) {
  if (typeof rawValue === 'number') {
    if (!Number.isFinite(rawValue)) return { ok: false, reason: 'Некоректна ціна (NaN)' };
    if (rawValue <= 0) return { ok: false, reason: 'Некоректна ціна (<= 0)' };
    return { ok: true, value: Math.round(rawValue * 100) / 100 };
  }

  const rawText = normalizeText(rawValue);
  if (!rawText) return { ok: false, reason: 'Некоректна ціна (порожнє значення)' };

  const stripped = rawText
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/(грн\.?|uah|₴)/gi, '')
    .replace(',', '.');

  if (!/^[+-]?\d+(\.\d+)?$/.test(stripped)) {
    return { ok: false, reason: 'Некоректна ціна (не є числом)' };
  }

  const num = Number(stripped);
  if (!Number.isFinite(num)) return { ok: false, reason: 'Некоректна ціна (NaN)' };
  if (num <= 0) return { ok: false, reason: 'Некоректна ціна (<= 0)' };

  return { ok: true, value: Math.round(num * 100) / 100 };
}

function detectDelimiter(headerLine) {
  let comma = 0;
  let semi = 0;
  let inQuotes = false;
  for (const ch of headerLine) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes) {
      if (ch === ',') comma += 1;
      if (ch === ';') semi += 1;
    }
  }
  return semi > comma ? ';' : ',';
}

function parseCsvRows(rawCsv) {
  const cleanText = rawCsv.replace(/^\uFEFF/, '');
  const firstBreak = cleanText.search(/\r?\n/);
  const firstLine = firstBreak === -1 ? cleanText : cleanText.slice(0, firstBreak);
  const delimiter = detectDelimiter(firstLine);

  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < cleanText.length; i += 1) {
    const ch = cleanText[i];
    const next = cleanText[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i += 1;
    } else if (ch === '\n' || ch === '\r') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

const FIELD_ALIASES = {
  sku: ['sku', 'артикул', 'code', 'код', 'id'],
  name: ['name', 'title', 'назва', 'товар', 'найменування'],
  category: ['category', 'cat', 'категорія', 'група'],
  price: ['price', 'cost', 'ціна', 'вартість'],
};

function resolveFieldKey(header) {
  const normalized = normalizeText(header).toLowerCase();
  for (const [canonical, aliases] of Object.entries(FIELD_ALIASES)) {
    if (aliases.includes(normalized)) return canonical;
  }
  return null;
}

function readRecords(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const isJson = filePath.toLowerCase().endsWith('.json') || raw.trim().startsWith('[');

  if (isJson) {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    const list = Array.isArray(parsed) ? parsed : parsed.products || [];
    return list.map((item, idx) => ({
      rowNumber: idx + 1,
      sku: item?.sku ?? item?.артикул ?? '',
      name: item?.name ?? item?.назва ?? '',
      category: item?.category ?? item?.категорія ?? '',
      price: item?.price ?? item?.ціна ?? '',
    }));
  }

  const rows = parseCsvRows(raw);
  if (rows.length <= 1) return [];

  const headers = rows[0].map(resolveFieldKey);
  return rows.slice(1).map((cells, idx) => {
    const rec = { rowNumber: idx + 2, sku: '', name: '', category: '', price: '' };
    headers.forEach((key, colIdx) => {
      if (key) rec[key] = cells[colIdx] ?? '';
    });
    return rec;
  });
}

function escapeCsvCell(value) {
  const str = String(value);
  return /[",\n\r;]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

function run() {
  const inputFile = process.argv[2] || 'products.csv';
  const resolvedInput = path.resolve(process.cwd(), inputFile);

  if (!fs.existsSync(resolvedInput)) {
    console.error(`Помилка: файл "${inputFile}" не знайдено.`);
    process.exit(1);
  }

  const records = readRecords(resolvedInput);
  const cleaned = [];
  const duplicates = [];
  const broken = [];
  const seenSkus = new Map();

  for (const row of records) {
    const sku = normalizeText(row.sku);
    const name = normalizeText(row.name);
    const category = normalizeText(row.category) || 'Без категорії';
    const priceRes = parsePrice(row.price);

    const reasons = [];
    if (!sku) reasons.push('відсутній sku');
    if (!name) reasons.push('відсутня назва');
    if (!priceRes.ok) reasons.push(priceRes.reason);

    if (reasons.length > 0) {
      broken.push({ rowNumber: row.rowNumber, sku: sku || '—', reasons });
      continue;
    }

    const dedupeKey = sku.toUpperCase();
    if (seenSkus.has(dedupeKey)) {
      duplicates.push({ rowNumber: row.rowNumber, sku, keptRow: seenSkus.get(dedupeKey) });
      continue;
    }

    seenSkus.set(dedupeKey, row.rowNumber);
    cleaned.push({ sku, name, category, price: priceRes.value });
  }

  const outputDir = path.dirname(resolvedInput);
  const jsonOutput = path.join(outputDir, 'cleaned_products.json');
  const csvOutput = path.join(outputDir, 'cleaned_products.csv');
  fs.writeFileSync(jsonOutput, JSON.stringify(cleaned, null, 2), 'utf8');

  const csvHeader = 'sku,name,category,price';
  const csvLines = cleaned.map((p) =>
    [p.sku, p.name, p.category, p.price].map(escapeCsvCell).join(',')
  );
  fs.writeFileSync(csvOutput, '\uFEFF' + [csvHeader, ...csvLines].join('\n'), 'utf8');

  console.log('=== Звіт очищення каталогу ===');
  console.log(`Вхідний файл: ${path.basename(resolvedInput)}`);
  console.log(`Всього рядків: ${records.length}`);
  console.log(`Пройшли перевірку: ${cleaned.length}`);
  console.log(`Дублікатів видалено: ${duplicates.length}`);
  console.log(`Битих рядків відкинуто: ${broken.length}`);

  if (broken.length > 0) {
    console.log('\nПричини відхилення:');
    for (const item of broken) {
      console.log(`  - Рядок ${item.rowNumber} (sku: ${item.sku}): ${item.reasons.join(', ')}`);
    }
  }
  console.log(`\nЗбережено:\n  ${jsonOutput}\n  ${csvOutput}`);
}

run();
