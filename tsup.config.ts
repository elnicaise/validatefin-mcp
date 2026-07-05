import { defineConfig } from 'tsup';
import path from 'node:path';
import { copyFileSync, mkdirSync } from 'node:fs';

export default defineConfig({
  entry: ['src/server.ts'],
  format: ['esm'],
  target: 'node20',
  bundle: true,
  clean: true,
  // libxml2-wasm ships a .wasm and saxon-js ships its runtime — keep them
  // external so they resolve from node_modules instead of being inlined.
  external: ['libxml2-wasm', 'saxon-js'],
  // Ship the compiled Schematron SEF(s) next to the bundle (read at runtime
  // via import.meta.url by the schematron validator).
  onSuccess: async () => {
    const schemaSrc = path.resolve(__dirname, '../ValidateFin.Web/public/schematron');
    const schemaDst = path.resolve(__dirname, 'dist/schematron');
    mkdirSync(schemaDst, { recursive: true });
    for (const f of ['en16931-ubl.sef.json', 'peppol-en16931-ubl.sef.json', 'xrechnung-ubl.sef.json', 'en16931-cii.sef.json', 'xrechnung-cii.sef.json']) {
      copyFileSync(path.join(schemaSrc, f), path.join(schemaDst, f));
    }
  },
  // Rend dist/server.js exécutable comme commande (npx)
  banner: { js: '#!/usr/bin/env node' },
  esbuildOptions(options) {
    // Résout l'alias "@/..." vers le code du site, pour inliner les validateurs.
    options.alias = { '@': path.resolve(__dirname, '../ValidateFin.Web/src') };
  },
});
