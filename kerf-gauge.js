/**
 * Parametric Laser Kerf Test Gauge Generator (100% browser/Node zero-dependency)
 * Produces exact 1:1 physical-scale LightBurn SVG and AutoCAD R12 DXF files for:
 *  - 'comb'   : Slot-Fit Kerf Comb (stepped slots around nominal material thickness)
 *  - 'tencut' : 10-Bar Cumulative Caliper Kerf Gauge (exact Kerf = (10*W - Sum) / 10)
 */

const MM_PER_IN = 25.4;

function r3(n) {
  return Number(n).toFixed(3);
}

function fmtLabel(mm, unit) {
  if (unit === 'in') return `${(mm / MM_PER_IN).toFixed(3)}"`;
  return `${mm.toFixed(2)}`;
}

/**
 * Generate a slot-fit kerf comb polygon + engraved labels + hanging hole.
 */
export function buildKerfCombSpec(opts = {}) {
  const unit = opts.unit === 'in' ? 'in' : 'mm';
  const materialMm = Math.max(0.5, Math.min(30, Number(opts.materialMm) || 3.0));
  const stepMm = Math.max(0.01, Math.min(1.0, Number(opts.stepMm) || 0.05));
  const rawCount = Math.round(Number(opts.slotCount) || 11);
  const slotCount = Math.max(5, Math.min(15, rawCount % 2 === 0 ? rawCount + 1 : rawCount));
  const slotDepthMm = Math.max(6, Math.min(25, Number(opts.slotDepthMm) || 12));
  const toothMm = Math.max(4, Math.min(15, Number(opts.toothMm) || 7.5));
  const topBandMm = 18;
  const endMarginMm = 8;

  const mid = Math.floor(slotCount / 2);
  const slots = [];
  let cursorX = endMarginMm;
  for (let i = 0; i < slotCount; i++) {
    const widthMm = Math.max(0.4, Number((materialMm + (i - mid) * stepMm).toFixed(4)));
    slots.push({
      index: i,
      x0: cursorX,
      x1: cursorX + widthMm,
      widthMm,
      label: fmtLabel(widthMm, unit)
    });
    cursorX += widthMm + (i < slotCount - 1 ? toothMm : endMarginMm);
  }

  const totalW = Number(cursorX.toFixed(3));
  const totalH = Number((topBandMm + slotDepthMm).toFixed(3));

  // Clockwise outer silhouette (origin top-left, y down)
  const outer = [
    [0, 0],
    [totalW, 0],
    [totalW, totalH]
  ];
  // Walk slots right-to-left along bottom edge (y = totalH -> topBandMm -> totalH)
  for (let i = slots.length - 1; i >= 0; i--) {
    const s = slots[i];
    outer.push([s.x1, totalH], [s.x1, topBandMm], [s.x0, topBandMm], [s.x0, totalH]);
  }
  outer.push([0, totalH]);

  const hole = { cx: 4.5, cy: 4.5, r: 2.0 };
  const title = unit === 'in'
    ? `KERF COMB ${(materialMm / MM_PER_IN).toFixed(3)}" STEP ${(stepMm / MM_PER_IN).toFixed(4)}" (kerfsheet.com)`
    : `KERF COMB ${materialMm.toFixed(2)}mm STEP ${stepMm.toFixed(2)}mm (kerfsheet.com)`;

  const labels = [
    { x: totalW / 2, y: 6.2, text: title, sizeMm: 3.1, anchor: 'middle' },
    ...slots.map(s => ({
      x: (s.x0 + s.x1) / 2,
      y: topBandMm - 2.6,
      text: s.label,
      sizeMm: unit === 'in' ? 2.1 : 2.35,
      anchor: 'middle'
    }))
  ];

  return {
    mode: 'comb',
    unit,
    widthMm: totalW,
    heightMm: totalH,
    materialMm,
    stepMm,
    slots,
    outerPolys: [outer],
    innerCutLines: [],
    holes: [hole],
    labels
  };
}

/**
 * Generate a 10-bar cumulative caliper kerf gauge.
 * 10 identical bars (each nominal barW = 10mm) inside an outer tray.
 * Physics: measuring all 10 cut bars stacked with calipers yields exact Kerf = (10*barW - MeasuredTotal) / 10.
 */
export function buildTenCutSpec(opts = {}) {
  const unit = opts.unit === 'in' ? 'in' : 'mm';
  const barW = unit === 'in' ? 0.5 * MM_PER_IN : 10.0; // 10mm or 0.500"
  const barH = 30.0;
  const padX = 8.0;
  const padTop = 14.0;
  const padBot = 8.0;
  const pocketW = 10 * barW;
  const totalW = Number((pocketW + 2 * padX).toFixed(3));
  const totalH = Number((barH + padTop + padBot).toFixed(3));

  const outer = [[0, 0], [totalW, 0], [totalW, totalH], [0, totalH]];
  const pocket = [
    [padX, padTop],
    [padX + pocketW, padTop],
    [padX + pocketW, padTop + barH],
    [padX, padTop + barH]
  ];

  // 9 interior vertical cut lines divide the pocket into 10 equal bars
  const innerCutLines = [];
  for (let i = 1; i <= 9; i++) {
    const x = padX + i * barW;
    innerCutLines.push([[x, padTop], [x, padTop + barH]]);
  }

  const nomLabel = unit === 'in' ? '5.000"' : '100.0mm';
  const labels = [
    { x: totalW / 2, y: 6.2, text: `10-CUT KERF GAUGE  |  KERF = (${nomLabel} - 10 BARS) / 10`, sizeMm: 3.1, anchor: 'middle' },
    { x: totalW / 2, y: 11.2, text: 'OR PUSH TIGHT IN FRAME: KERF = GAP / 11  (kerfsheet.com)', sizeMm: 2.3, anchor: 'middle' }
  ];
  for (let i = 0; i < 10; i++) {
    labels.push({
      x: padX + (i + 0.5) * barW,
      y: padTop + barH / 2 + 1.4,
      text: String(i + 1),
      sizeMm: 3.6,
      anchor: 'middle'
    });
  }

  return {
    mode: 'tencut',
    unit,
    widthMm: totalW,
    heightMm: totalH,
    barWidthMm: barW,
    outerPolys: [outer],
    innerPolys: [pocket],
    innerCutLines,
    holes: [{ cx: 4.0, cy: 4.5, r: 1.8 }],
    labels
  };
}

export function generateKerfGaugeSvg(spec) {
  const pad = 2;
  const vbW = spec.widthMm + pad * 2;
  const vbH = spec.heightMm + pad * 2;
  const wAttr = spec.unit === 'in' ? `${(vbW / MM_PER_IN).toFixed(4)}in` : `${r3(vbW)}mm`;
  const hAttr = spec.unit === 'in' ? `${(vbH / MM_PER_IN).toFixed(4)}in` : `${r3(vbH)}mm`;

  const polyStr = pts => pts.map(([x, y]) => `${r3(x + pad)},${r3(y + pad)}`).join(' ');

  const innerParts = [];
  for (const h of spec.holes || []) {
    innerParts.push(`    <circle cx="${r3(h.cx + pad)}" cy="${r3(h.cy + pad)}" r="${r3(h.r)}" />`);
  }
  for (const p of spec.innerPolys || []) {
    innerParts.push(`    <polygon points="${polyStr(p)}" />`);
  }
  for (const [[x1, y1], [x2, y2]] of spec.innerCutLines || []) {
    innerParts.push(`    <line x1="${r3(x1 + pad)}" y1="${r3(y1 + pad)}" x2="${r3(x2 + pad)}" y2="${r3(y2 + pad)}" />`);
  }

  const outerParts = (spec.outerPolys || []).map(p => `    <polygon points="${polyStr(p)}" />`);
  const engraveParts = (spec.labels || []).map(l => {
    const safe = String(l.text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return `    <text x="${r3(l.x + pad)}" y="${r3(l.y + pad)}" font-size="${r3(l.sizeMm)}" text-anchor="${l.anchor || 'middle'}">${safe}</text>`;
  });

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${wAttr}" height="${hAttr}" viewBox="0 0 ${r3(vbW)} ${r3(vbH)}">`,
    `  <!-- Generated by KerfSheet (https://kerfsheet.com/kerf-test-generator/) -->`,
    `  <!-- LightBurn Layer Guide: Green = INNER_CUTS (cut 1st), Red = OUTER_CUTS (cut 2nd), Blue = ENGRAVE -->`,
    `  <g id="ENGRAVE" fill="#0066ff" stroke="none" font-family="Arial, Helvetica, sans-serif">`,
    ...engraveParts,
    `  </g>`,
    `  <g id="INNER_CUTS" fill="none" stroke="#00aa44" stroke-width="0.15">`,
    ...innerParts,
    `  </g>`,
    `  <g id="OUTER_CUTS" fill="none" stroke="#ff0000" stroke-width="0.15">`,
    ...outerParts,
    `  </g>`,
    `</svg>`
  ].join('\n');
}

export function generateKerfGaugeDxf(spec) {
  const scale = spec.unit === 'in' ? 1 / MM_PER_IN : 1;
  const insunits = spec.unit === 'in' ? 1 : 4;
  const H = spec.heightMm;
  const sx = x => (x * scale).toFixed(4);
  const sy = y => ((H - y) * scale).toFixed(4); // DXF Y-up

  const lines = [
    '0', 'SECTION', '2', 'HEADER',
    '9', '$ACADVER', '1', 'AC1009',
    '9', '$INSUNITS', '70', String(insunits),
    '0', 'ENDSEC',
    '0', 'SECTION', '2', 'TABLES',
    '0', 'TABLE', '2', 'LAYER', '70', '3',
    '0', 'LAYER', '2', 'INNER_CUTS', '70', '0', '62', '3', '6', 'CONTINUOUS',
    '0', 'LAYER', '2', 'OUTER_CUTS', '70', '0', '62', '1', '6', 'CONTINUOUS',
    '0', 'LAYER', '2', 'ENGRAVE', '70', '0', '62', '5', '6', 'CONTINUOUS',
    '0', 'ENDTAB', '0', 'ENDSEC',
    '0', 'SECTION', '2', 'ENTITIES'
  ];

  const emitPoly = (layer, pts, closed = true) => {
    lines.push('0', 'POLYLINE', '8', layer, '66', '1', '70', closed ? '1' : '0');
    for (const [x, y] of pts) {
      lines.push('0', 'VERTEX', '8', layer, '10', sx(x), '20', sy(y), '30', '0.0');
    }
    lines.push('0', 'SEQEND', '8', layer);
  };

  for (const h of spec.holes || []) {
    lines.push('0', 'CIRCLE', '8', 'INNER_CUTS', '10', sx(h.cx), '20', sy(h.cy), '30', '0.0', '40', (h.r * scale).toFixed(4));
  }
  for (const p of spec.innerPolys || []) emitPoly('INNER_CUTS', p, true);
  for (const [[x1, y1], [x2, y2]] of spec.innerCutLines || []) {
    lines.push('0', 'LINE', '8', 'INNER_CUTS', '10', sx(x1), '20', sy(y1), '30', '0.0', '11', sx(x2), '21', sy(y2), '31', '0.0');
  }
  for (const p of spec.outerPolys || []) emitPoly('OUTER_CUTS', p, true);
  for (const l of spec.labels || []) {
    lines.push(
      '0', 'TEXT', '8', 'ENGRAVE',
      '10', sx(l.x), '20', sy(l.y), '30', '0.0',
      '40', (l.sizeMm * scale).toFixed(4),
      '1', String(l.text),
      '72', '1', '11', sx(l.x), '21', sy(l.y), '31', '0.0'
    );
  }

  lines.push('0', 'ENDSEC', '0', 'EOF', '');
  return lines.join('\r\n');
}
