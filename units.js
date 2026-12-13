/**
 * KerfSheet Unit System & Smart Cut-List Paste Parser
 * Internal canonical geometry unit is ALWAYS millimeters (mm).
 * Seamless bi-directional formatting & parsing for US Imperial (in, fractional in, ft) and Metric (mm, cm, m).
 */

export const MM_PER_INCH = 25.4;
export const MM_PER_FOOT = 304.8;

export function toMm(value, unit = 'mm') {
  const v = Number(value);
  if (!Number.isFinite(v)) return NaN;
  const u = String(unit || 'mm').toLowerCase().trim();
  if (u === 'in' || u === 'inch' || u === 'inches' || u === '"') return v * MM_PER_INCH;
  if (u === 'ft' || u === 'foot' || u === 'feet' || u === "'") return v * MM_PER_FOOT;
  if (u === 'cm') return v * 10;
  if (u === 'm') return v * 1000;
  return v;
}

export function fromMm(mm, unit = 'mm') {
  const v = Number(mm);
  if (!Number.isFinite(v)) return 0;
  return unit === 'in' ? v / MM_PER_INCH : v;
}

export function formatDim(mm, unit = 'mm', decimals = null) {
  const v = fromMm(mm, unit);
  const d = decimals !== null ? decimals : (unit === 'in' ? 2 : 1);
  const s = v.toFixed(d).replace(/\.0+$/, '').replace(/(\.\d*[1-9])0+$/, '$1');
  return unit === 'in' ? `${s}"` : `${s} mm`;
}

export function formatDimValue(mm, unit = 'mm', decimals = null) {
  const v = fromMm(mm, unit);
  const d = decimals !== null ? decimals : (unit === 'in' ? 3 : 1);
  return Number(v.toFixed(d));
}

export function formatPair(wMm, hMm, unit = 'mm') {
  if (unit === 'in') {
    const w = formatDimValue(wMm, 'in', 2);
    const h = formatDimValue(hMm, 'in', 2);
    return `${w}" × ${h}"`;
  }
  const w = formatDimValue(wMm, 'mm', 1);
  const h = formatDimValue(hMm, 'mm', 1);
  return `${w} × ${h} mm`;
}

export function formatLength(mm, unit = 'mm') {
  if (unit === 'in') {
    const ft = mm / MM_PER_FOOT;
    if (ft >= 1) return `${ft.toFixed(1)} ft`;
    return `${(mm / MM_PER_INCH).toFixed(1)} in`;
  }
  const m = mm / 1000;
  if (m >= 1) return `${m.toFixed(2)} m`;
  return `${mm.toFixed(0)} mm`;
}

export function formatArea(mm2, unit = 'mm') {
  if (unit === 'in') {
    const sqFt = mm2 / (MM_PER_FOOT * MM_PER_FOOT);
    return `${sqFt.toFixed(2)} sq ft`;
  }
  const sqM = mm2 / 1e6;
  return `${sqM.toFixed(2)} m²`;
}

/**
 * Parse a numeric expression that may include US fractional inches:
 *   "18-1/2", "18 1/2", "3/4", "24.5", "4'"
 */
export function parseDimensionToken(raw, defaultUnit = 'mm') {
  if (raw == null) return NaN;
  let s = String(raw).trim().replace(/[”″]/g, '"').replace(/[’′]/g, "'");
  if (!s) return NaN;

  let unit = defaultUnit;
  if (/"$|in(?:ch|ches)?$/i.test(s)) {
    unit = 'in';
    s = s.replace(/(?:"|in(?:ch|ches)?)$/i, '').trim();
  } else if (/'$|ft$|feet$/i.test(s)) {
    unit = 'ft';
    s = s.replace(/(?:'|ft|feet)$/i, '').trim();
  } else if (/mm$/i.test(s)) {
    unit = 'mm';
    s = s.replace(/mm$/i, '').trim();
  } else if (/cm$/i.test(s)) {
    unit = 'cm';
    s = s.replace(/cm$/i, '').trim();
  } else if (/m$/i.test(s)) {
    unit = 'm';
    s = s.replace(/m$/i, '').trim();
  }

  // Mixed fraction e.g. "18-1/2" or "18 3/4"
  const mixed = s.match(/^(\d+)\s*[-\s]\s*(\d+)\s*\/\s*(\d+)$/);
  if (mixed) {
    const val = Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3]);
    return toMm(val, unit === 'mm' ? 'in' : unit);
  }
  // Pure fraction e.g. "3/4"
  const frac = s.match(/^(\d+)\s*\/\s*(\d+)$/);
  if (frac && Number(frac[2]) > 0) {
    const val = Number(frac[1]) / Number(frac[2]);
    return toMm(val, unit === 'mm' ? 'in' : unit);
  }

  const num = Number(s);
  if (!Number.isFinite(num) || num <= 0) return NaN;
  return toMm(num, unit);
}

/**
 * Parse pasted cut lists from Excel, Google Sheets, CSV, or plain text:
 * Supports:
 *   "Cabinet Side, 24, 18, 4"
 *   "24\" x 18-1/2\" x 6"
 *   "450x320 qty 12 Side Panel"
 *   "Shelf\t600\t300\t8"
 */
export function parseCutListText(rawText, defaultUnit = 'in') {
  const lines = String(rawText || '').split(/\r?\n/);
  const items = [];
  const skipped = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const raw = lines[idx].trim();
    if (!raw || /^#|\/\//.test(raw)) continue;
    // Skip header rows
    if (/^(?:name|part|label|sku|width|length|w)\b/i.test(raw) && /(?:height|length|qty|quantity|h)/i.test(raw)) {
      continue;
    }

    const cleaned = raw.replace(/[×✕＊]/g, 'x').replace(/[”″]/g, '"').replace(/[’′]/g, "'");
    let label = '';
    let wMm = NaN;
    let hMm = NaN;
    let qty = 1;

    // 1. Tab or CSV separated columns: [Label?, W, H, Qty?] or [W, H, Qty?, Label?]
    if (cleaned.includes('\t') || (cleaned.includes(',') && !/\d,\d{3}\b/.test(cleaned))) {
      const cols = cleaned.split(cleaned.includes('\t') ? /\t+/ : /\s*,\s*/).map(c => c.trim()).filter(Boolean);
      const parsedCols = cols.map(c => parseDimensionToken(c, defaultUnit));
      const numIndices = [];
      for (let i = 0; i < cols.length; i++) {
        if (Number.isFinite(parsedCols[i])) numIndices.push(i);
      }
      if (numIndices.length >= 2) {
        wMm = parsedCols[numIndices[0]];
        hMm = parsedCols[numIndices[1]];
        if (numIndices.length >= 3) {
          const qRaw = Number(cols[numIndices[2]].replace(/[^\d.]/g, ''));
          if (Number.isFinite(qRaw) && qRaw >= 1) qty = Math.round(qRaw);
        }
        const textCols = cols.filter((_, i) => !numIndices.slice(0, 3).includes(i));
        label = textCols.join(' ').trim();
      }
    }

    // 2. Dimension pattern: 24" x 18-1/2" (optional x qty or qty N)
    if (!Number.isFinite(wMm) || !Number.isFinite(hMm)) {
      const dimTok = String.raw`(?:\d+\s*[-\s]\s*\d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?)\s*(?:"|'|mm|cm|m|in(?:ch|ches)?|ft)?`;
      const rx = new RegExp(`(${dimTok})\\s*[x*]\\s*(${dimTok})(?:\\s*[x*]\\s*(\\d+))?`, 'i');
      const m = cleaned.match(rx);
      if (m) {
        wMm = parseDimensionToken(m[1], defaultUnit);
        hMm = parseDimensionToken(m[2], defaultUnit);
        if (m[3]) qty = Math.max(1, parseInt(m[3], 10));
        let rest = (cleaned.slice(0, m.index) + ' ' + cleaned.slice(m.index + m[0].length)).trim();
        const qm = rest.match(/(?:qty|quantity|pcs|pieces|ea|x)\s*[:=]?\s*(\d+)|(\d+)\s*(?:pcs|pieces|ea|units)\b/i);
        if (qm) {
          qty = Math.max(1, parseInt(qm[1] || qm[2], 10));
          rest = rest.replace(qm[0], '').trim();
        }
        label = rest.replace(/^[-:|,;\s]+|[-:|,;\s]+$/g, '').trim();
      }
    }

    if (Number.isFinite(wMm) && Number.isFinite(hMm) && wMm >= 2 && hMm >= 2) {
      items.push({
        label: label || `Part ${items.length + 1}`,
        w: Math.round(wMm * 100) / 100,
        h: Math.round(hMm * 100) / 100,
        quantity: Math.max(1, Math.min(10000, qty))
      });
    } else {
      skipped.push({ lineNo, raw });
    }
  }

  return { items, skipped };
}
