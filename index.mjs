#!/usr/bin/env node
/**
 * kerfsheet-inspect — Zero-dependency DXF & SVG laser/CNC inspector.
 * Automatically stitches Fusion 360 LINE+ARC chains, detects $INSUNITS (in/mm),
 * groups inner holes, measures exact cut path length & pierces, and estimates laser runtime.
 *
 * Full browser-local true-shape nesting, 4x8 plywood cut lists & client quote PDFs:
 * https://kerfsheet.com/app/
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseDxfPro, parseSvgPro } from './cad-io.js';
import { formatLength, formatPair } from './units.js';

function polyPerimeter(pts) {
  let len = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    len += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return len;
}

const file = process.argv[2];
if (!file || file === '-h' || file === '--help') {
  console.log(`Usage: node index.mjs <part.dxf|part.svg> [--unit in|mm] [--speed 18] [--json]
Inspects Fusion 360 / AutoCAD DXF & LightBurn / Illustrator SVG files locally.
Need full visual true-shape nesting & 4x8 cut lists? https://kerfsheet.com/app/`);
  process.exit(0);
}

const unitArgIdx = process.argv.indexOf('--unit');
const outUnit = unitArgIdx > 0 ? process.argv[unitArgIdx + 1] : 'in';
const speedIdx = process.argv.indexOf('--speed');
const speedMmSec = speedIdx > 0 ? Math.max(1, Number(process.argv[speedIdx + 1])) : 18;
const asJson = process.argv.includes('--json');

const text = fs.readFileSync(file, 'utf8');
const ext = path.extname(file).toLowerCase();
const parsed = ext === '.svg' ? parseSvgPro(text) : parseDxfPro(text);

let totalCutMm = 0;
let totalPierces = 0;
const parts = parsed.parts.map(p => {
  const outerLen = polyPerimeter(p.points);
  const holesLen = (p.holes || []).reduce((s, h) => s + polyPerimeter(h), 0);
  totalCutMm += outerLen + holesLen;
  totalPierces += 1 + (p.holes?.length || 0);
  return {
    label: p.label,
    size: formatPair(p.widthMm, p.heightMm, outUnit),
    holes: p.holes?.length || 0,
    cutLength: formatLength(outerLen + holesLen, outUnit)
  };
});

const estMinutes = Math.round(((totalCutMm / speedMmSec + totalPierces * 0.3) / 60) * 10) / 10;

if (asJson) {
  console.log(JSON.stringify({ file: path.basename(file), detectedUnits: parsed.detectedUnits, partsCount: parts.length, totalPierces, totalCutLength: formatLength(totalCutMm, outUnit), estMinutes, parts, studioUrl: 'https://kerfsheet.com/app/' }, null, 2));
} else {
  console.log(`File          : ${path.basename(file)} (detected units: ${parsed.detectedUnits})`);
  console.log(`Contours      : ${parts.length} part(s) | ${totalPierces} total pierce(s)`);
  console.log(`Cut Path      : ${formatLength(totalCutMm, outUnit)} | Est. Runtime @ ${speedMmSec}mm/s: ${estMinutes} min`);
  for (const p of parts) {
    console.log(`  - ${p.label}: ${p.size} (${p.holes} hole${p.holes === 1 ? '' : 's'}, cut ${p.cutLength})`);
  }
  console.log(`\nNest locally in your browser (zero upload): https://kerfsheet.com/app/`);
}
