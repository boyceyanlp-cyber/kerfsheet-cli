# KerfSheet Inspector CLI (`kerfsheet-cli`)

**Zero-dependency command-line inspector for Fusion 360 / AutoCAD DXF and LightBurn / Illustrator SVG files.**

Companion open-source utility to **[KerfSheet](https://kerfsheet.com/)** — the 100% browser-local true-shape DXF/SVG nesting, 4×8 plywood cut-list optimizer, shop remnant vault, and laser/CNC quote generator.

## Why Use This?
- **No Cloud Conversion / No Deepnest Error 522**: Parses DXF & SVG locally in Node.js >=20 with zero npm packages.
- **Fusion 360 `LINE` + `ARC` Chain Stitching**: Automatically stitches disconnected segments into closed contours.
- **Automatic Unit & Inner Hole Detection**: Reads DXF `$INSUNITS` (inches/mm) and physical SVG units, grouping interior bolt/keyring holes with their parent part.
- **Instant Cut Length & Runtime Estimation**: Sums outer + interior hole perimeters and pierce counts before you fire the laser or quote a client.
- **Parametric 1:1 Laser Kerf Test Gauge Generator**: Generate exact millimeter/inch Slot-Fit Kerf Combs or 10-Cut Caliper Gauges as color-coded LightBurn SVGs or AutoCAD R12 DXFs.

## Quick Start

```bash
git clone https://github.com/boyceyanlp-cyber/kerfsheet-cli.git
cd kerfsheet-cli
node index.mjs examples/bracket.dxf --unit in --speed 18
node index.mjs path/to/signs.svg --unit mm --json
node index.mjs kerf-gauge --mode comb --thickness 3.0 --step 0.05 --out kerf-comb.svg
node index.mjs kerf-gauge --mode tencut --unit mm --out kerf-10cut.dxf
```

Example output on `examples/bracket.dxf` (4" × 3" bracket with 4 disconnected Fusion 360 `LINE` segments + 1" centered `CIRCLE` bolt hole):

```text
File          : bracket.dxf (detected units: in)
Contours      : 1 part(s) | 2 total pierce(s)
Cut Path      : 1.4 ft | Est. Runtime @ 18mm/s: 0.4 min
  - DXF Part 1: 4" × 3" (1 hole, cut 1.4 ft)
```

## Full Visual Nesting, 4×8 Cut Lists & Client Quote PDFs

Drop your DXF/SVG files or Excel cut lists straight into **[KerfSheet Studio](https://kerfsheet.com/app/)** (100% local browser Web Worker — your files never leave your computer):

- **Free Parametric Kerf Gauge Generator**: [kerfsheet.com/kerf-test-generator](https://kerfsheet.com/kerf-test-generator/)
- **Deepnest Alternative**: [kerfsheet.com/deepnest-alternative](https://kerfsheet.com/deepnest-alternative/)
- **LightBurn Color-Coded SVG Nesting**: [kerfsheet.com/lightburn-nesting](https://kerfsheet.com/lightburn-nesting/)
- **4×8 Plywood Cut List Optimizer**: [kerfsheet.com/plywood-cut-list](https://kerfsheet.com/plywood-cut-list/)
- **Laser Cutting Cost Calculator**: [kerfsheet.com/laser-cost-calculator](https://kerfsheet.com/laser-cost-calculator/)
