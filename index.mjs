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
import { buildKerfCombSpec, buildTenCutSpec, generateKerfGaugeSvg, generateKerfGaugeDxf } from './kerf-gauge.js';

function polyPerimeter(pts) {
  let len = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    len += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return len;
}

function getArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  return idx > 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

const cmd = process.argv[2];
if (!cmd || cmd === '-h' || cmd === '--help') {
  console.log(`Usage:
  node index.mjs <part.dxf|part.svg> [--unit in|mm] [--speed 18] [--json]
  node index.mjs kerf-gauge [--mode comb|tencut] [--unit mm|in] [--thickness 3.0] [--step 0.05] [--slots 11] [--out gauge.svg|gauge.dxf]

Zero-dependency local DXF/SVG laser inspector & parametric kerf test gauge generator.
Visual browser-local nesting, shop remnants & client quote PDFs: https://kerfsheet.com/app/`);
  process.exit(0);
}

if (cmd === 'kerf-gauge' || cmd === '--kerf-gauge') {
  const mode = getArg('--mode', 'comb');
  const unit = getArg('--unit', 'mm') === 'in' ? 'in' : 'mm';
  const rawThick = Number(getArg('--thickness', unit === 'in' ? '0.125' : '3.0'));
  const rawStep = Number(getArg('--step', unit === 'in' ? '0.002' : '0.05'));
  const slots = Number(getArg('--slots', '11'));
  const outPath = getArg('--out', '');
  const spec = mode === 'tencut'
    ? buildTenCutSpec({ unit })
    : buildKerfCombSpec({
        unit,
        materialMm: unit === 'in' ? rawThick * 25.4 : rawThick,
        stepMm: unit === 'in' ? rawStep * 25.4 : rawStep,
        slotCount: slots
      });
  const isDxf = outPath.toLowerCase().endsWith('.dxf') || process.argv.includes('--dxf');
  const content = isDxf ? generateKerfGaugeDxf(spec) : generateKerfGaugeSvg(spec);
  if (outPath) {
    fs.writeFileSync(outPath, content, 'utf8');
    console.log(`Wrote ${isDxf ? 'AutoCAD R12 DXF' : 'LightBurn SVG'} (${spec.widthMm.toFixed(1)} × ${spec.heightMm.toFixed(1)} mm) -> ${outPath}`);
    console.log('Interactive web generator: https://kerfsheet.com/kerf-test-generator/');
  } else {
    process.stdout.write(content);
  }
  process.exit(0);
}

const file = cmd;
const outUnit = getArg('--unit', 'in');
const speedMmSec = Math.max(1, Number(getArg('--speed', '18')));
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
