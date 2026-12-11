#!/usr/bin/env node
// Pre-compress www/index.html at build time so the HTTP server can hand a gzip
// body straight from the embedded resource. Runtime stays dependency-free (no
// zlib linked into vgww.exe): the compressed bytes are baked next to the raw
// RCDATA payload and selected per request by Accept-Encoding.
//
// Usage: node scripts/gen-webui-gz.mjs <input.html> <output.gz>
import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const [, , inputPath, outputPath] = process.argv;
if (!inputPath || !outputPath) {
  console.error('usage: gen-webui-gz.mjs <input.html> <output.gz>');
  process.exit(2);
}

const raw = readFileSync(inputPath);
// level 9 + a fixed mtime so the artifact is reproducible across builds.
const gz = gzipSync(raw, { level: 9, mtime: 0 });

// Guard: a corrupt/hollow compression would silently downgrade the transfer.
if (gz.length === 0 || gz.length >= raw.length) {
  console.error(`FAIL gen-webui-gz: gzip ${gz.length}B not smaller than raw ${raw.length}B`);
  process.exit(1);
}

writeFileSync(outputPath, gz);
console.log(`OK gen-webui-gz: ${raw.length}B -> ${gz.length}B (${(100 * gz.length / raw.length).toFixed(1)}%)`);
