#!/usr/bin/env -S deno run --allow-read --allow-write

import { parse } from "https://deno.land/std@0.118.0/flags/mod.ts";
import { join, relative } from "https://deno.land/std@0.118.0/path/mod.ts";
import { walk } from "https://deno.land/std@0.118.0/fs/walk.ts";
import { ensureDir } from "https://deno.land/std@0.118.0/fs/ensure_dir.ts";
import { brightGreen, gray, red, yellow } from "https://deno.land/std@0.118.0/fmt/colors.ts";
import type { EQBand, EQInfo, ProductInfo, VendorInfo } from "./types.ts";

const DATABASE_DIR = "database";
const MAX_BANDS = 32;

// OPRA band type -> SoundSource filter type abbreviation
const FILTER_TYPE_MAP: Record<string, string> = {
  peak_dip: "PK",
  high_shelf: "HS",
  low_shelf: "LS",
  low_pass: "LP",
  high_pass: "HP",
};

// Band types that SoundSource does not support
const UNSUPPORTED_TYPES = new Set(["band_pass", "band_stop"]);

// CLI
const args = parse(Deno.args, {
  string: ["output-dir"],
  boolean: ["dry-run", "help"],
  alias: { h: "help", o: "output-dir", n: "dry-run" },
  default: { "output-dir": "soundsource", "dry-run": false },
});

if (args.help) {
  console.log(`Usage: soundsource.ts [options]

Export OPRA EQ data as SoundSource-compatible .txt profile files.

Options:
  -o, --output-dir <dir>  Output directory (default: soundsource/)
  -n, --dry-run           Print what would be written without writing files
  -h, --help              Show this help message
`);
  Deno.exit(0);
}

const outputDir = args["output-dir"];
const dryRun = args["dry-run"];

// ---------------------------------------------------------------------------
// Collect vendor/product names and EQ entries
// ---------------------------------------------------------------------------

const vendorNames = new Map<string, string>();   // vendor_slug -> display name
const productNames = new Map<string, string>();   // product_slug -> display name

interface EQEntry {
  vendorSlug: string;
  productSlug: string;
  eq: EQInfo;
}

const eqEntries: EQEntry[] = [];

for await (
  const entry of walk(DATABASE_DIR, { includeFiles: true, exts: ["json"], match: [/info\.json$/] })
) {
  const relativePath = relative(DATABASE_DIR, entry.path);
  const parts = relativePath.split("/");

  let data;
  try {
    data = JSON.parse(await Deno.readTextFile(entry.path));
  } catch (e) {
    console.error(red("ERROR"), `Failed to parse ${entry.path}: ${e}`);
    continue;
  }

  // Vendor: vendors/<slug>/info.json
  if (parts[0] === "vendors" && parts.length === 3 && parts[2] === "info.json") {
    const vendorSlug = parts[1];
    const vendor = data as VendorInfo;
    vendorNames.set(vendorSlug, vendor.name);
  }
  // Product: vendors/<slug>/products/<slug>/info.json
  else if (
    parts[0] === "vendors" && parts[2] === "products" &&
    parts.length === 5 && parts[4] === "info.json"
  ) {
    const productSlug = parts[3];
    const product = data as ProductInfo;
    productNames.set(productSlug, product.name);
  }
  // EQ: vendors/<slug>/products/<slug>/eq/<slug>/info.json
  else if (
    parts[0] === "vendors" && parts[2] === "products" &&
    parts[4] === "eq" && parts.length === 7 && parts[6] === "info.json"
  ) {
    eqEntries.push({
      vendorSlug: parts[1],
      productSlug: parts[3],
      eq: data as EQInfo,
    });
  }
}

// ---------------------------------------------------------------------------
// Format helpers
// ---------------------------------------------------------------------------

/** Sanitise a string for use as a filename (no path separators or illegal chars). */
function sanitiseFilename(name: string): string {
  return name
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[. ]+|[. ]+$/g, "");
}

/** Format a number as it should appear in SoundSource (strip trailing zeros). */
function fmt(n: number): string {
  return Number.isInteger(n) ? n.toFixed(1) : String(n);
}

function formatBand(index: number, band: EQBand): string | null {
  const abbrev = FILTER_TYPE_MAP[band.type];
  if (!abbrev) {
    if (UNSUPPORTED_TYPES.has(band.type)) {
      console.error(yellow("WARN"), `Skipping unsupported band type "${band.type}" at Fc ${band.frequency} Hz`);
    } else {
      console.error(red("ERROR"), `Unknown band type "${band.type}"`);
    }
    return null;
  }

  // LP and HP filters have slope instead of gain/Q
  if (band.type === "low_pass" || band.type === "high_pass") {
    return `Filter ${index}: ON ${abbrev} Fc ${Math.round(band.frequency)} Hz`;
  }

  const gain = band.gain_db ?? 0;
  const q = band.q ?? 1;
  return `Filter ${index}: ON ${abbrev} Fc ${Math.round(band.frequency)} Hz Gain ${fmt(gain)} dB Q ${fmt(q)}`;
}

function formatProfile(eq: EQInfo): string {
  const lines: string[] = [];
  lines.push(`Preamp: ${fmt(eq.parameters.gain_db)} dB`);

  let bands = eq.parameters.bands;
  if (bands.length > MAX_BANDS) {
    console.error(
      yellow("WARN"),
      `EQ has ${bands.length} bands, truncating to ${MAX_BANDS}`,
    );
    bands = bands.slice(0, MAX_BANDS);
  }

  let filterIndex = 1;
  for (const band of bands) {
    const line = formatBand(filterIndex, band);
    if (line) {
      lines.push(line);
      filterIndex++;
    }
  }

  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Generate output
// ---------------------------------------------------------------------------

let written = 0;
let skipped = 0;

for (const { vendorSlug, productSlug, eq } of eqEntries) {
  // Build filename from author + details
  const nameParts = [eq.author];
  if (eq.details) nameParts.push(eq.details);
  const filename = sanitiseFilename(nameParts.join(" ")) + ".txt";

  const dir = join(outputDir, vendorSlug, "products", productSlug);
  const filePath = join(dir, filename);

  const content = formatProfile(eq);

  if (dryRun) {
    console.log(gray("DRY-RUN"), filePath);
    skipped++;
    continue;
  }

  await ensureDir(dir);
  await Deno.writeTextFile(filePath, content);
  console.log(brightGreen("WRITE"), filePath);
  written++;
}

if (dryRun) {
  console.log(`\nDry run complete. ${skipped} file(s) would be written to ${outputDir}/`);
} else {
  console.log(`\nDone. Wrote ${written} file(s) to ${outputDir}/`);
}
