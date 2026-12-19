import { defineConfig } from 'tsup';
import path from 'node:path';
import { copyFileSync, mkdirSync } from 'node:fs';
// Le registre Factur-X n'importe rien : tsup le charge tel quel. Les SEF des 5 profils sont
// lus DANS le registre, pas recopiés ici — un profil ajouté là part dans le paquet sans
// seconde liste à tenir (smoke.mjs prouve ensuite que chacun tourne depuis le dist).
import { FACTURX_PROFILES } from '../ValidateFin.Web/src/data/facturxRelease';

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
  //
  // ⚠️ 'peppol-en16931-ubl.sef.json' A ÉTÉ RETIRÉ DE CETTE LISTE le 13/07/2026.
  // Publier sur npm est une redistribution, et OpenPeppol n'accorde aucune licence sur
  // ses artefacts de validation (« may not be modified, re-distribute … without the prior
  // consent of OpenPEPPOL AISBL »). Les versions ≤ 1.2.1 déjà publiées le contiennent :
  // elles doivent être dépréciées. Les 5 packs restants sont sous EUPL 1.2 / Apache-2.0.
  // Pour réactiver : voir docs/licence-peppol-2026-07-13.md.
  onSuccess: async () => {
    const schemaSrc = path.resolve(__dirname, '../ValidateFin.Web/public/schematron');
    const schemaDst = path.resolve(__dirname, 'dist/schematron');
    mkdirSync(schemaDst, { recursive: true });
    // Les deux SEF EN 16931 1.3.16 (11/12/2026) sont ceux du profil XRechnung (validate_xrechnung),
    // qui reproduit la configuration KoSIT : CEN 1.3.16 + XRechnung 2.6.0. smoke.mjs prouve
    // qu'ils tournent DANS le dist.
    // Les 5 SEF de Factur-X 1.10.0 / ZUGFeRD 2.6.0 (FeRD, Apache-2.0, 11/12/2026) : un par profil,
    // choisis sur le BT-24 par validate_ubl.
    for (const f of ['en16931-ubl.sef.json', 'xrechnung-ubl.sef.json', 'en16931-cii.sef.json', 'xrechnung-cii.sef.json', 'cius-ro-ubl.sef.json',
      'en16931-ubl-1.3.16.sef.json', 'en16931-cii-1.3.16.sef.json', ...FACTURX_PROFILES.map((p) => p.sef)]) {
      copyFileSync(path.join(schemaSrc, f), path.join(schemaDst, f));
    }
    // Le paquet npm doit porter les notices des artefacts tiers qu'il embarque :
    // l'EUPL 1.2 (EN 16931, CIUS-RO) et l'Apache-2.0 (XRechnung) l'EXIGENT toutes deux.
    // Le paquet déclare "license": "MIT" — ce qui ne vaut que pour NOTRE code.
    copyFileSync(
      path.resolve(__dirname, '../ValidateFin.Web/public/vendor/THIRD-PARTY-NOTICES.txt'),
      path.resolve(__dirname, 'dist/THIRD-PARTY-NOTICES.txt'),
    );
    // Et une COPIE des licences elles-mêmes (11/12/2026) : un lien ne suffit pas.
    // EUPL 1.2 art. 5 : « a copy of the Licence with every copy of the Work » (EN 16931,
    // CIUS-RO) ; Apache-2.0 §4(a) : « a copy of this License » (XRechnung, et Factur-X / ZUGFeRD
    // de FeRD depuis le 11/12/2026). Textes officiels copiés sans modification dans LICENSES/
    // (voir LICENSES/README.txt). guard-publish.mjs refuse de publier si l'un d'eux manque.
    const licDst = path.resolve(__dirname, 'dist/licenses');
    mkdirSync(licDst, { recursive: true });
    for (const f of ['EUPL-1.2.txt', 'Apache-2.0-KoSIT-xrechnung-schematron.txt', 'Apache-2.0-FeRD-zugferd.txt']) {
      copyFileSync(path.resolve(__dirname, '../LICENSES', f), path.join(licDst, f));
    }
  },
  // Rend dist/server.js exécutable comme commande (npx)
  banner: { js: '#!/usr/bin/env node' },
  esbuildOptions(options) {
    // Résout l'alias "@/..." vers le code du site, pour inliner les validateurs.
    options.alias = { '@': path.resolve(__dirname, '../ValidateFin.Web/src') };
  },
});
