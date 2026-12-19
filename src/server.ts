import './dom-polyfill.js'; // MUST be imported first
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

// Import direct des validateurs (PAS via @/lib/api, qui tire d'autres deps serveur).
import { validateSepaLocal } from '@/lib/validators/sepaValidator';
import { validateUblLocal } from '@/lib/validators/ublValidator';
import {
  EN16931_RELEASE, EN16931_XRECHNUNG_RELEASE, XRECHNUNG_SCHEMATRON_RELEASE, KOSIT_XRECHNUNG_CONFIGURATION,
} from '@/data/en16931Release';
import { PEPPOL_RELEASES, PEPPOL_RELEASE_VERSIONS, type PeppolReleaseVersion } from '@/lib/peppol/peppolReleases';
import { PEPPOL_CL008_GAP, PEPPOL_EQUIVALENCE, peppolTimeline } from '@/lib/peppol/peppolEvidence';
import { FACTURX_RELEASE, DIN_FERD_NOTICE_TEXT } from '@/data/facturxRelease';
import { DGFIP_APPLIED_RULES } from '@/data/dgfipSource';
import { FRENCH_SCOPE_COUNTRIES } from '@/lib/validators/frenchMandate';
import { validateCamtLocal } from '@/lib/validators/camtValidator';
import { validateAchLocal } from '@/lib/validators/achValidator';
import { validateKsefLocal } from '@/lib/validators/ksefValidator';
import { ksefQrNotCheckedOffline, validateKsefQr } from '@/lib/qr/ksefQr';
import { validateFatturaPaLocal } from '@/lib/validators/fatturaPaValidator';
import { validateEfacturaLocal } from '@/lib/validators/efacturaValidator';
import { validateVerifactuLocal } from '@/lib/validators/verifactuValidator';
import { validateFacturaeLocal } from '@/lib/validators/facturaeValidator';
import { validateFedwireLocal } from '@/lib/validators/fedwireValidator';
import { validateIban } from '@/lib/iban';
import { validateAba } from '@/lib/validators/abaValidator';
import { canadianRoutingNotChecked, validateCanadianRoutingList } from '@/lib/validators/canadianRouting';
import { usTaxIdNotChecked, validateUsTaxIdList } from '@/lib/validators/usTaxId';
import { validateLei } from '@/lib/validators/leiValidator';
import { bankHolidayReport, CALENDAR_CURRENCIES } from '@/lib/paymentDays/report';
import { validateNav } from '@/lib/validators/navValidator';
import { validateJpk } from '@/lib/validators/jpkValidator';
import { validateIntervat } from '@/lib/validators/intervatValidator';
import { validateEch0217 } from '@/lib/validators/ech0217Validator';
import { validateDatevLocal } from '@/lib/validators/datevValidator';
import { validatePixBrCode } from '@/lib/qr/pixBrCode';
import { validatePortugalQr } from '@/lib/qr/portugalQr';
import { validateCreditorId } from '@/lib/sepaCreditorId';
import { parseSepaForStatement, generateCamt053 } from '@/lib/testGenerator';
import { parseMt940, mt940ToCamt053 } from '@/lib/mt940Parser';
import { parseMt103 } from '@/lib/mt103Parser';
import { parseBai2, bai2ToCamt053 } from '@/lib/bai2Parser';
import { parseCoda, codaToCamt053 } from '@/lib/codaParser';
import { parseCfonb, cfonbToCamt053 } from '@/lib/cfonbParser';
import { parseCpa005Text } from '@/lib/cpa005Parser';
import { decodeEpcQr, encodeEpcQr, buildEpcPayload, EMPTY_EPC } from '@/lib/qr/epcQr';
import { decodeSwissQr } from '@/lib/qr/swissQrBill';
import { readCamt } from '@/lib/converters/camtReader';
import { camtToMt940 } from '@/lib/converters/camtToMt940';
import { camtToCsv } from '@/lib/converters/camtToCsv';
import {
    NOT_CHECKED,
    isDateInCalendarScope,
    sctExecutionOutlook,
    sddDueDateOutlook,
    sddRefundWindow,
} from '@/lib/sepa/sepaDates';
import {
    TARGET_CALENDAR_FROM_YEAR,
    isTargetDay,
    isValidIsoDate,
    targetClosingDayOn,
    targetClosingDays,
} from '@/lib/sepa/targetCalendar';

const server = new McpServer({ name: 'validatefin', version: '1.3.2' });

// Attribution surfaced with every result: brands ValidateFin inside the AI answer
// and gives the user a click-through (measurable as a referral in analytics).
//
// 🔴 It used to end with "no data left your machine" — false whenever the assistant's model runs
// in the cloud: the tools receive the file CONTENT as an argument (see `xml`, `content` below),
// so the file is already in the conversation with the model's provider before this server sees
// it. What is true, and proven by running all 40 tools with every Node network API trapped
// (mcp/no-network.mjs), is narrower: THIS server makes no network call and sends nothing to
// ValidateFin. The assistant reads this line and may repeat it to the user: it must say exactly
// that. Guarded by ValidateFin.Web/src/data/mcpPrivacyClaims.test.ts.
const ATTRIBUTION =
  'Validated on this machine by the ValidateFin MCP server — https://validatefin.com (free; the server made no network call and sent nothing to ValidateFin; the file content is still part of this AI conversation).';

/** Vrai quand le résultat dit que le XSD et le Schematron de FeRD ont été appliqués (CII Factur-X). */
function ranFerdArtefacts(result: unknown): boolean {
  const summary = (result as { summary?: { facturxProfile?: unknown } } | null)?.summary;
  return !!summary?.facturxProfile;
}

/** Même corpus pour chaque release : un seul nombre de documents (peppolEvidence.test.ts). */
const PEPPOL_DOCUMENTS = PEPPOL_EQUIVALENCE[PEPPOL_RELEASES[0].version].documents;

/** Le contrôle des adresses électroniques, commun à validate_ubl et validate_xrechnung. */
const ELECTRONIC_ADDRESS_SCOPE = " ELECTRONIC ADDRESSES: summary.electronicAddress is present only when the seller's or the buyer's electronic address (BT-34, BT-49: EndpointID and its schemeID) cannot be right: a code Peppol has withdrawn (the replacement is named), a wrong way of writing the number, wrong check digits. It is apart from the verdict: always a warning, never a change of isValid, so report it separately, with the source of each issue. Its absence does not mean the company is registered on Peppol: nothing is sent to the network.";

/** La réponse d'un validateur de fichier : le résultat, l'attribution, et la mention de DIN quand elle est due. */
function validatorAnswer(result: unknown) {
  return {
    content: [
      { type: 'text' as const, text: JSON.stringify(result, null, 2) },
      { type: 'text' as const, text: ATTRIBUTION },
      // Condition de DIN pour les artefacts de FeRD (docs/licence-ferd-facturx-2026-12-11.md) :
      // une application qui s'en sert le dit visiblement à son utilisateur.
      ...(ranFerdArtefacts(result) ? [{ type: 'text' as const, text: DIN_FERD_NOTICE_TEXT }] : []),
    ],
  };
}

function registerValidator(
  name: string,
  description: string,
  validate: (file: File) => Promise<unknown>,
) {
  server.registerTool(
    name,
    {
      description,
      inputSchema: { xml: z.string().describe('The XML file content to validate') },
    },
    async ({ xml }: { xml: string }) => {
      const file = new File([xml], 'input.xml', { type: 'application/xml' });
      return validatorAnswer(await validate(file));
    },
  );
}

registerValidator(
  'validate_sepa',
  'Validate a SEPA payment file — Credit Transfer (pain.001) or Direct Debit (pain.008) — against the official ISO 20022 XSD schemas and the EPC Rulebook business rules: IBAN, BIC, amounts and control sums, plus, for direct debits, the mandate (MndtId + signature date), Creditor Scheme Identifier (ICS) and sequence type. Runs locally, no network call.',
  validateSepaLocal,
);
// Pas registerValidator : un paramètre de plus, facultatif. Absent, la release Peppol est celle du jour.
server.registerTool(
  'validate_ubl',
  {
    description: `Validate a UBL invoice or credit note (EN 16931 / Peppol BIS Billing 3.0 syntax) against the OFFICIAL OASIS UBL 2.1 schema (structure: unknown elements, sequence order, data types) AND the OFFICIAL EN 16931 Schematron (release ${EN16931_RELEASE.version}, published by the European Commission; for a document that declares Peppol, the release that goes with the Peppol release applied, see PEPPOL). Returns the failed business rules with their official IDs (BR-*, BR-CO-*), schema errors prefixed [XSD]. Accepts both the UBL and CII syntaxes. A CII document whose specification identifier (BT-24) declares a Factur-X / ZUGFeRD profile (MINIMUM, BASIC WL, BASIC or EXTENDED) is checked with the XSD and the Schematron that FeRD publishes for that profile (Factur-X ${FACTURX_RELEASE.facturX} / ZUGFeRD ${FACTURX_RELEASE.zugferd}; summary.facturxProfile says which, and summary.notCheckedOffline what they do not cover); any other CII is checked against the official UN/CEFACT CII D16B schema and the EN 16931 Schematron. Runs locally, no network call. PEPPOL: on a UBL document that declares Peppol BIS Billing 3 (CustomizationID), the Peppol BIS Billing rules also run, by default in the release that is mandatory on the Peppol network on the day of validation: ${peppolTimeline()}. They run in ValidateFin's own implementation, not OpenPeppol's Schematron (OpenPeppol publishes no licence for it); for each release, equivalence with the official Schematron was verified on ${PEPPOL_DOCUMENTS} documents. Pass peppol_release to apply a given release instead: summary.peppolRules.releaseSituation then says whether it is in force that day. summary.peppolRules.release names the Peppol release that ran, summary.en16931Release the EN 16931 release. Fatal rules are returned as errors and warning rules as warnings, with their Peppol IDs; summary.peppolRules says whether they ran and which fired. ${PEPPOL_CL008_GAP.ruleId} is checked only in part: an electronic-address scheme that the European Commission's EAS list contains but Peppol refuses (${PEPPOL_CL008_GAP.notReported} of its ${PEPPOL_CL008_GAP.commissionSchemes} schemes, e.g. ${PEPPOL_CL008_GAP.example}) is not reported (summary.notCheckedOffline). A Peppol access point may still reject an invoice that passes here. FRANCE: when the country codes of both parties are French (${FRENCH_SCOPE_COUNTRIES.join(', ')}), summary.frenchMandate also reports what the French e-invoicing reform asks for: the SIREN of the seller and of the buyer (presence, 9 digits, check digit, schemeID 0002), the delivery address, the category of operation, and ${DGFIP_APPLIED_RULES.length} rules that the French tax administration (DGFiP) publishes for the data that approved platforms extract from the invoice and pass on to it, always as warnings (among them the “cadre de facturation”, BT-23, and the data of a VAT group member, “assujetti unique”). It is apart from the verdict: it never changes isValid, even when it holds errors, so report it separately, with summary.frenchMandate.source and what summary.frenchMandate.notCheckedOffline lists (the directory of recipients, AFNOR XP Z12-012, not read).${ELECTRONIC_ADDRESS_SCOPE}`,
    inputSchema: {
      xml: z.string().describe('The XML file content to validate'),
      peppol_release: z.enum(PEPPOL_RELEASE_VERSIONS).optional().describe('Release of Peppol BIS Billing 3 to apply to a UBL document that declares Peppol BIS Billing 3 (the EN 16931 rules follow it). Leave it out to apply the release of the day.'),
    },
  },
  async ({ xml, peppol_release }: { xml: string; peppol_release?: PeppolReleaseVersion }) => {
    const file = new File([xml], 'input.xml', { type: 'application/xml' });
    return validatorAnswer(await validateUblLocal(file, 'peppol', { peppolRelease: peppol_release }));
  },
);
registerValidator(
  'validate_xrechnung',
  `Validate a German XRechnung invoice — the German CIUS of EN 16931, mandatory for B2G — as KoSIT's official validator configuration does (validator-configuration-xrechnung ${KOSIT_XRECHNUNG_CONFIGURATION.tag}): the OFFICIAL schema (OASIS UBL 2.1, or UN/CEFACT CII D16B), the EN 16931 Schematron release ${EN16931_XRECHNUNG_RELEASE.version} that KoSIT pairs with XRechnung, and KoSIT's XRechnung Schematron ${XRECHNUNG_SCHEMATRON_RELEASE.version} (BR-DE-*, BR-TMP-*, and the PEPPOL-EN16931-* rules KoSIT adapted). The KoSIT scenario is chosen from the specification identifier (BT-24) and its custom levels are applied (error, warning or information; summary.information holds the latter). A document that matches no KoSIT scenario is not accepted, as KoSIT's validator recommends. Returns failed rules with their IDs, schema errors prefixed [XSD]; summary.xrechnungProfile names the scenario. Runs locally, no network call.${ELECTRONIC_ADDRESS_SCOPE}`,
  (file: File) => validateUblLocal(file, 'xrechnung'),
);
registerValidator(
  'validate_camt',
  'Validate an ISO 20022 camt cash-management file and extract account, balances and entries: camt.053 (bank-to-customer statement), camt.052 (account report / intraday) or camt.054 (debit/credit notification). Versions .02, .06, .08, .10 and .11. Runs locally, no network call.',
  validateCamtLocal,
);
registerValidator(
  'validate_efactura',
  'Validate a Romanian e-invoice (RO e-Factura / RO_CIUS) and report whether ANAF would REJECT it, with the exact rule it would quote. Three layers, in the order ANAF itself runs them: (1) the OASIS UBL 2.1 XSD — Invoice (FACT1) or CreditNote (FCN); (2) the OFFICIAL CIUS-RO Schematron published by the Romanian Ministry of Finance (ro16931-ubl-1.0.9, in force since 05/06/2024), executed as published — it carries both the EN 16931 core rules (BR-*, BR-CO-*, BR-CL-*) and the Romanian ones (BR-RO-001 CustomizationID must be CIUS-RO:1.0.1, BR-RO-020 invoice type code, BR-RO-100/101/160/202 Bucharest SECTOR1-SECTOR6 spelling, BR-RO-030 RON currency, the BR-RO-L* length limits...), with their verbatim Romanian messages; (3) the fiscal-identity check that is NOT in the Schematron and that Schematron-only validators miss entirely — the CUI check digit and the CNP/NIF, which ANAF rejects under its own code ERRIdentif ("CUI cumparator incorect", "CNP sau NIF vanzator incorect"). The CNP check verifies both the check digit AND that the encoded date of birth exists; the anonymous B2C identifier 0000000000000 is recognised as valid. A clean result means the FILE is clean: the summary also lists what only the SPV can check (the depositor identity, the taxpayer registry, the 5-working-day deadline). CII files are refused rather than simulated: the Ministry publishes no Schematron for that syntax. Runs locally, no network call.',
  validateEfacturaLocal,
);
registerValidator(
  'validate_verifactu',
  'Validate a Spanish Verifactu / SIF billing record submission (RegFactuSistemaFacturacion) and report whether the AEAT would REJECT it, with the exact official code it would return. Two layers: (1) the OFFICIAL AEAT XSD (SuministroLR.xsd + SuministroInformacion.xsd) — structure, closed enumerations (TipoFactura F1/F2/F3/R1-R5, CalificacionOperacion S1/S2/N1/N2, ClaveRegimen, TipoHuella), and the DD-MM-AAAA date format; (2) 105 of the AEAT\'s 247 error codes, checked on the content of the file as its rules document \'Validaciones\' v1.2.2 (08/04/2026) describes them, quoted with their verbatim Spanish label and code: identity (1108, 1188, 1234), dates (1112, 1146, 1152), invoice type (1114-1119, 1189/1190), tax regime and classification (1198, 1205, 1245, 1252), rates (1124, 1162) and amounts (1142, CuotaRepercutida vs base x rate, tolerance +/-10 EUR; 1144; 1150). The schema covers 45 more codes. When the submission answers a request from the AEAT (RemisionRequerimiento), business errors are reported as accepted, as section 4.3.2 of the rules says. THE DIFFERENTIATOR: it RECOMPUTES THE HUELLA — the chained SHA-256 fingerprint that makes the invoice chain tamper-evident, where each record hashes the previous record\'s fingerprint. The implementation reproduces the three official test vectors of the AEAT hash specification (v0.1.2, 27/08/2024). A wrong huella is NOT a rejection: it is code 2000, series 2xxx = \'Aceptado con errores\' — the AEAT records the entry anyway, to be corrected. The tool follows the AEAT\'s own taxonomy, not intuition. The answer says what is not checked (summary.coverage and notCheckedOffline): 44 codes depend on the AEAT\'s registers or systems (the NIF in the censo, duplicates, the signing certificate, a clock tolerance published nowhere), 10 belong to the consultation service, and for 43 the rules document does not say when the message is returned. Independent tool: not certified, approved or endorsed by the Agencia Tributaria. Runs locally, no network call.',
  validateVerifactuLocal,
);
registerValidator(
  'validate_facturae',
  'Validate a Spanish Facturae electronic invoice — the official B2G format required for invoicing Spanish public administrations via FACe (law 25/2013), and one of the accepted B2B formats. Two layers: (1) the OFFICIAL XSD published by facturae.gob.es (Ministerio de Hacienda / Ministerio de Asuntos Económicos), selected from the root namespace — version 3.2 (2009), 3.2.1 (2014) or 3.2.2 (current) — covering structure, data types, cardinalities and closed code lists; (2) COHERENCE controls derived from the schema\'s own official formulas, reported as warnings (Facturae/FACe publishes no numbered offline rejection list, unlike Italy\'s SdI): line TotalCost = Quantity x UnitPriceWithoutTax; GrossAmount = TotalCost - discounts + charges; TotalGrossAmountBeforeTaxes = TotalGrossAmount - TotalGeneralDiscounts + TotalGeneralSurcharges; per-tax TaxAmount = TaxableBase x TaxRate; TotalTaxOutputs = sum of tax amounts; InvoiceTotal = TotalGrossAmountBeforeTaxes + TotalTaxOutputs - TotalTaxesWithheld; batch InvoicesCount and TotalInvoicesAmount. It also checks the FORM of the seller/buyer NIF/CIF/NIE (only to flag an impossible form — never a checksum, which no Spanish authority publishes), and whether a XAdES <ds:Signature> is PRESENT. Honest scope, listed on screen (notCheckedOffline): the cryptographic validity of the XAdES signature (certificate chain to a trusted CA, OCSP/CRL revocation, the Facturae signature policy) is NOT verified; nor is the NIF against the AEAT censo, the DIR3 codes (oficina contable / órgano gestor / unidad tramitadora) or the FACe registration status. Independent tool: not certified, approved or endorsed by the Ministerio de Hacienda or facturae.gob.es. Official XSD schemas retrieved from facturae.gob.es on 13 July 2026. Runs locally, no network call — validating here does not submit the file to FACe.',
  validateFacturaeLocal,
);
registerValidator(
  'validate_ksef',
  'Validate a Polish KSeF FA(3) structured invoice (Krajowy System e-Faktur) against the OFFICIAL Ministry of Finance XSD schema published on crd.gov.pl — mandatory since 1 February 2026 (sales over PLN 200m) and 1 April 2026 (everyone else). Checks document structure, data types, cardinalities and closed code lists (RodzajFaktury, VAT rates), recognises and clearly reports files still using the retired FA(2) schema, applies the rules the ministry publishes for the file itself (as errors: an encoding other than UTF-8, an XML processing instruction, a reserved character, an issue date later than today in Poland; a BOM is seen only if the text passed here still carries it), and additionally reports — as non-blocking warnings — the default size limit, the NIP mod-11 check digit and the coherence of the VAT totals (P_13_*, P_14_*, P_15) with the invoice lines. Runs locally, no network call.',
  validateKsefLocal,
);

// Le QR d'une facture KSeF. Deux entrées pour la facture, et elles ne se valent pas : un texte passé
// par une conversation peut avoir changé de fins de ligne, donc d'empreinte. Le moteur en tire un
// avertissement, jamais une erreur ; seuls les octets donnent une réponse sûre.
server.registerTool(
  'validate_ksef_qr',
  {
    description:
      'Check the QR code printed on a Polish KSeF invoice, given the text read from it (a link). KOD I is /invoice/{seller NIP}/{DD-MM-YYYY}/{fingerprint}; KOD II, only on an offline invoice not yet sent to KSeF, is /certificate/{context type}/{context}/{seller NIP}/{certificate number}/{fingerprint}/{signature}. Checks the host against the three the Ministry of Finance publishes (production, DEMO, TEST: any other host is an error, the code may be a scam), the NIP and its check digit, the date, and the form of the fingerprint (SHA-256 in Base64URL, 43 characters). With the XML invoice, recomputes the SHA-256 and compares it, together with the seller NIP and the issue date. With the issuer\'s PUBLIC certificate, verifies the signature of KOD II (RSASSA-PSS or ECDSA P-256). Read `verdict`, NOT `isValid`: "invalid" = at least one error; "well-formed" = correct form but nothing compared, so never report it as verified; "verified" = compared with the file or the certificate, and it matches. FINGERPRINT: it covers every byte of the file. Pass `invoiceBase64` (the raw bytes of the original file) for a sure answer. With `invoiceXml` (text), a match is a proof but a difference is NOT: pasting can change line endings or the encoding, and it is reported as a warning. HONEST SCOPE (notCheckedOffline): whether the invoice is in KSeF, whether the certificate was issued by KSeF and is still valid, whether the issuer had the right to invoice for the seller, the text printed under the code. Never open the link on the user\'s behalf: doing so sends the invoice data to the ministry. Never ask for a private key. Runs locally, no network call.',
    inputSchema: {
      payload: z.string().describe('The text read from the QR code, starting with https://. One code per call: an offline invoice has two.'),
      invoiceBase64: z.string().optional().describe('Base64 of the raw bytes of the XML invoice, exactly as it was sent to KSeF. Preferred: the only input that gives a sure answer on the fingerprint'),
      invoiceXml: z.string().optional().describe('The XML invoice as text. Ignored when invoiceBase64 is given. A different fingerprint is then a warning, not a proof'),
      certificate: z.string().optional().describe('The issuer\'s PUBLIC KSeF certificate, PEM or Base64 DER, to verify the signature of KOD II. Never a private key'),
    },
  },
  async ({ payload, invoiceBase64, invoiceXml, certificate }: { payload: string; invoiceBase64?: string; invoiceXml?: string; certificate?: string }) => {
    const result = await validateKsefQr(payload, {
      invoice: invoiceBase64 ? Uint8Array.from(Buffer.from(invoiceBase64, 'base64')) : invoiceXml || undefined,
      certificate: certificate || undefined,
    });
    return validatorAnswer({ ...result, notCheckedOffline: ksefQrNotCheckedOffline() });
  },
);

registerValidator(
  'validate_nav',
  
  'Validate a Hungarian NAV Online Szamla 3.0 invoice (InvoiceData) and report which codes of the Hungarian tax authority (NAV) it triggers, separating the codes that REJECT the invoice (errors, isValid false) from the warnings the NAV returns while ACCEPTING it (summary.warnings, isValid stays true). EVERY invoice issued in Hungary is reported through this XML, with no threshold, since 2021 - and when completenessIndicator is true the XML IS the electronic invoice itself in the meaning of the Hungarian VAT act, not a mere data report. Two layers: (1) the OFFICIAL NAV XSD, published by the tax authority on github.com/nav-gov-hu under the MIT licence - structure, data types, cardinalities and closed code lists; (2) twelve of the checks the NAV publishes itself, each returned in summary.issues with its official code, its severity and its verbatim English message. Blocking: INVOICE_LINE_MISSING, LINE_NUMBER_NOT_SEQUENTIAL, INCORRECT_DATE_INVOICE_DELIVERY_TO_FROM. Warnings: SUPPLIER_CUSTOMER_MATCH_TAXPAYER, SUPPLIER_CUSTOMER_MATCH_BANKACCOUNT, INCORRECT_VAT_CODE_SUPPLIER, INCORRECT_LINE_DATA_SELF_LINE_NUMBER, and five calculation rules, judged with the tolerance the NAV publishes (1% of the amount, at least 1 HUF or 0.01 of the invoice currency). Batch invoices (several <invoice> in one file) and header-only modification documents (which legitimately carry no lines) are both handled; a file that refers to another invoice does not say whether it modifies or cancels it, and when a verdict depends on that, summary.undecided says so. Honest scope: summary.scope states how many of the NAV codes are applied (3 of 118 blocking, 9 of 147 warnings, 16 of which the NAV itself no longer applies), and notCheckedOffline lists the codes that require the NAV database (invoice-number uniqueness, the customer tax number against the NAV register, the modification chain, the match between the seller and the authenticated account). The adoszam check digit is deliberately NOT implemented: no official source publishes the formula. Independent tool: not certified, approved or endorsed by the NAV. Runs locally, no network call.',
  validateNav,
);
registerValidator(
  'validate_jpk',
  
  'Validate a Polish JPK_V7M(3) VAT control file against the OFFICIAL Ministry of Finance XSD (crd.gov.pl), variant (3), in force since 1 February 2026. THIS IS NOT AN INVOICE and NOT KSeF: a JPK_V7M is the monthly VAT return (<Deklaracja>, the P_* boxes) PLUS the sales and purchase registers (<Ewidencja>, the K_* columns) - and the link between the two is where the value is. Beyond the schema, it reports - as NON-BLOCKING WARNINGS - whether the registers actually feed the return (the sum of each K_* column against the matching P_* box, for the boxes that are the pure sum of one column; sales rows marked FP, invoices for sales already recorded on a cash register, are left out because they do not increase the return), whether the control counters match the number of rows, whether the rows are numbered 1, 2, 3..., and the NIP mod-11 check digit. Why warnings and not errors: the specification of the JPK gateway (e-dokumenty.mf.gov.pl) has a status for business-rule errors (428) but does not say which rules it covers, so no one can honestly claim that the gateway would reject the file for this; and the Ministry\'s own two sample files would not pass a blocking check - both use a placeholder NIP that fails its check digit, and one declares zero sales rows while carrying one. Honest scope (notCheckedOffline): the NIP against the register, acceptance by the JPK gateway, the KSeF cross-check, and the accounting truth. Runs locally, no network call.',
  validateJpk,
);

registerValidator(
  'validate_intervat',
  'Validate a Belgian Intervat VAT filing (SPF Finances) against the OFFICIAL SPF Finances XSD (Intervat version 14.x, CC0). Three filings, recognised by their namespace: the periodic VAT return (VATConsignment, form 625), the annual listing of VAT-registered customers (ClientListingConsignment, form 725) and the intra-Community listing (IntraConsignment, form 723); a file may carry several returns, each checked and named by its SequenceNumber. Beyond the schema, it reports - as NON-BLOCKING WARNINGS - grid 71 or 72 recomputed as form 625 prints it (grids 54+55+56+57+61+63 minus grids 59+62+64, only one of the two filled in), the counters (VATDeclarationsNbr, ClientListingsNbr, IntraListingsNbr, ClientsNbr) and totals (TurnOverSum, VATAmountSum, AmountSum) against the lines, the SequenceNumber order, the mod-97 check digits of Belgian VAT numbers, and for the intra-Community listing the rules of the SPF instructions for form 723 (no customer at 0.00, one line per customer and code, no service to Northern Ireland, no GB number, the shape of foreign VAT numbers per country). Why warnings and not errors: the SPF publishes no list of the checks Intervat runs, so no one can honestly claim Intervat would reject the file for this. A customer below 250 euros or with a negative balance is NOT reported: the instructions for form 725 require it in some cases. The European Commission schema the SPF XSD imports is not shipped; the two telephone types they use from it are supplied instead. Honest scope (notCheckedOffline): whether the VAT numbers exist (Crossroads Bank for Enterprises, VIES), the electronic VAT mandate of the representative, the checks Intervat itself runs, and the accounting truth. Runs locally, no network call.',
  validateIntervat,
);

registerValidator(
  'validate_ech0217',
  "Validate a Swiss VAT return file in the eCH-0217 V2.0.0 format (VATDeclaration, the E-MWST specification of the Verein eCH, Fachgruppe Steuern; reused under its section 10 with the author named) against the OFFICIAL eCH XSD, with the imported eCH schemas bundled. The standard says any violation of its controls leads to the rejection of the XML file, so the controls decidable on the file alone are ERRORS, each with its official code and label: MWST-0001 (the schema), MWST-0005 (figure 299 against the sum of the supplies), MWST-0006 (payableTax recomputed for the method declared, final rounding to two decimals or 5 centimes in favour of the taxable person) and MWST-0007 (a tax rate never published by the ESTV, effective method only). As non-blocking WARNINGS: the mod-11 check digit of the Swiss UID (eCH-0097), a settlement method that does not fit the period, a period that runs backwards. Rates are not tied to the period: an old rate stays allowed after a change, only a rate never published is reported. Honest scope (notCheckedOffline): MWST-0002 (registered method), 0003 (registered period), 0004 (duplicate first submission), 0008 (approved net tax rates), 0009 (UID of the account) and the accounting truth. Runs locally, no network call.",
  validateEch0217,
);

// DATEV-Format is CSV, not XML: its own input field, and the file name (the format names files EXTF_…csv).
server.registerTool(
  'validate_datev',
  {
    description: "Check a DATEV-Format (EXTF) file, the CSV posting batch (Buchungsstapel) imported by accounting software of DATEV eG, before importing it: the 31 fields of the header (format version 700, category, format name and version, consultant and client numbers, fiscal year, account length, period), then each booking line of a posting batch (required fields, amounts with a decimal comma, debit/credit sign S or H, accounts, voucher date within the year of the header, voucher field and text lengths, currency). ERRORS are what the published DATEV-Format description imposes; WARNINGS are points that DATEV's own example files do not respect either (they are never blocking). For other categories only the header is checked, and a warning says so. The input is TEXT: the character set and the BOM are not judged here (the web tool judges them on the file). Rules written by ValidateFin from the public documentation; independent tool, no link with DATEV eG; not a substitute for the official checking program or the import. Honest scope (notCheckedOffline): the client set-up in DATEV, whether accounts and tax keys exist, formats other than the posting batch, the verdict of the official checking program and of the import, and the accounting truth. Runs locally, no network call.",
    inputSchema: {
      content: z.string().describe('The DATEV-Format (EXTF) CSV content to check, as text'),
      fileName: z.string().optional().describe('The file name, e.g. EXTF_Buchungsstapel.csv (optional; the format expects EXTF_ at the start)'),
    },
  },
  async ({ content, fileName }: { content: string; fileName?: string }) => validatorAnswer(await validateDatevLocal(content, { fileName })),
);

// FatturaPA (Italy). Not registerValidator: a real Italian invoice is very often a SIGNED
// .xml.p7m (a binary CAdES envelope), which cannot survive a round-trip through a JSON
// string — hence `contentBase64`. And the file NAME carries meaning here: SdI control 00001
// judges the transmission file name, so we let the caller pass the real one instead of
// inventing "input.xml" and reporting a nomenclature warning about our own placeholder.
server.registerTool(
  'validate_fatturapa',
  {
    description:
      'Validate an Italian electronic invoice (FatturaPA) and report whether the Sistema di Interscambio (SdI) would REJECT it, with the exact rejection code it would return. Two layers. (1) The official Agenzia delle Entrate XSD, in the edition in force on the day of validation — v1.2.3 for FPR12/FPA12 and v1.0.2 for FSM10 until 10/01/2027, v1.2.4 and v1.0.3 from 11/01/2027 (they add the RegimeFiscale value RF21; both share one namespace, and the SdI applies the edition in force on the day it receives the file; `summary.schemaVersion` says which one ran) — which is SdI control 00200 (conformance to the format): elements out of sequence, a missing mandatory field or a value outside a closed list are reported as 00200. `summary.schemaChecked` is true when it ran; if it is false, the schema engine failed to load, and the result must not be reported as "the SdI would accept this file". (2) The SdI\'s own substantive controls, sourced from the "Elenco dei controlli effettuati sul file fattura del SdI" v2.0 (31/01/2025) for invoices to public administrations and from the "Allegato A - Specifiche tecniche" v1.9.1 (31/03/2026) for private (FPR12) and simplified (FSM10) invoices, and reported with their official code and verbatim Italian label — 00301/00306 (fiscal identifier check digits), 00313 (XXXXXXX for a customer in Italy), 00330 (a PEC address of the SdI itself), 00460 (a simplified invoice above 400 EUR), 00421 (Imposta, tolerance 1 cent), 00422 (ImponibileImporto, tolerance 1 EURO), 00423 (PrezzoTotale), 00424, 00425, 00427 (CodiceDestinatario length vs FormatoTrasmissione), 00428, 00400/00401/00429/00430 (Natura vs AliquotaIVA), 00445 (generic N2/N3/N6, withdrawn 01/01/2021), 00409 (duplicate within a lotto), 00471-00476 (TipoDocumento constraints), and more. Handles FPR12 (private), FPA12 (public administration), FSM10 (simplified) and invoice batches (lotti). Accepts signed CAdES .p7m envelopes via contentBase64 — the envelope is opened and its XML validated, but the SIGNATURE ITSELF IS NOT VERIFIED (that needs the trusted-CA list and an online revocation check: SdI controls 00100-00107). The summary also lists the SdI controls that cannot run offline because they query a government registry (Anagrafe Tributaria, IndicePA, the SdI\'s duplicate history), so a clean result is never mistaken for a guaranteed acceptance. Runs locally, no network call.',
    inputSchema: {
      xml: z.string().optional().describe('The FatturaPA XML content (for an unsigned .xml file)'),
      contentBase64: z.string().optional().describe('Base64 of the raw file bytes — use this for a signed .xml.p7m (CAdES) envelope'),
      fileName: z.string().optional().describe('The file name as it would be transmitted to the SdI (e.g. IT01234567890_00001.xml) — checked against the SdI naming rule, control 00001'),
    },
  },
  async ({ xml, contentBase64, fileName }: { xml?: string; contentBase64?: string; fileName?: string }) => {
    if (!xml && !contentBase64) {
      return {
        isError: true,
        content: [{ type: 'text' as const, text: 'Provide either `xml` (an unsigned FatturaPA) or `contentBase64` (a signed .xml.p7m).' }],
      };
    }
    const bytes = contentBase64
      ? Uint8Array.from(Buffer.from(contentBase64, 'base64'))
      : new TextEncoder().encode(xml!);
    const name = fileName ?? (contentBase64 ? 'input.xml.p7m' : 'input.xml');
    const file = new File([bytes], name, { type: 'application/xml' });
    const result = await validateFatturaPaLocal(file);

    // The web tool paints this case AMBER. The MCP has no UI, so the caveat has to travel with
    // the payload: when the schema engine fails to load, `isValid: true` means "no SdI control
    // failed", NOT "the SdI would accept it" — control 00200 did not run. Without this line an
    // assistant reads a green boolean and tells its user the invoice is fine. (From 13/07 to
    // 11/12/2026 the AdE XSD was not bundled at all and this caveat fired on every file.)
    const caveat = result.summary && !result.summary.schemaChecked
      ? '⚠️ SdI control 00200 (XSD conformance) DID NOT RUN — the schema engine failed to load (see summary.schemaChecked). `isValid: true` therefore means "no SdI substantive control failed", NOT "the SdI would accept this file": a structurally invalid invoice may go unnoticed. Report it as such.'
      : null;

    return {
      content: [
        ...(caveat ? [{ type: 'text' as const, text: caveat }] : []),
        { type: 'text' as const, text: JSON.stringify(result, null, 2) },
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

// ACH / NACHA fixed-width file (not XML) — takes the raw file content as text.
server.registerTool(
  'validate_ach',
  {
    description:
      'Validate a US ACH / NACHA file in the fixed-width Nacha format: 94-character records, the record structure (File Header, Batch Header, Entry Detail, Addenda, Batch Control, File Control), the ABA routing-number check digit (3-7-1), the entry hash, and all batch and file control totals (debits, credits, entry/addenda count, block count). Dated Nacha rules are applied by the date the file carries, as warnings: since 20 March 2026, the batch description must read PAYROLL for PPD credits that pay a salary and PURCHASE for consumer debits that pay for goods bought online. Runs locally, no network call.',
    inputSchema: { content: z.string().describe('The raw ACH / NACHA file content (fixed-width, 94-character records)') },
  },
  async ({ content }: { content: string }) => {
    const file = new File([content], 'input.ach', { type: 'text/plain' });
    const result = await validateAchLocal(file);
    return {
      content: [
        { type: 'text' as const, text: JSON.stringify(result, null, 2) },
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

// IBAN validation (mod-97 checksum, country/length) — takes a plain string.
server.registerTool(
  'validate_iban',
  {
    description: 'Validate an IBAN: length, country code and mod-97 checksum. For a Norwegian IBAN, also the national check digit of the account number (mod 11): a mismatch comes back in `warnings` and `nationalCheck`, never as an error, and a remainder of 1 is reported as not checked. Runs locally, no network call.',
    inputSchema: { iban: z.string().describe('The IBAN to validate, e.g. FR7630006000011234567890189') },
  },
  async ({ iban }: { iban: string }) => {
    const result = validateIban(iban);
    return {
      content: [
        { type: 'text' as const, text: JSON.stringify(result, null, 2) },
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

// ABA routing number validation (US) — check digit 3-7-1, structure, Fed district.
server.registerTool(
  'validate_aba',
  {
    description: 'Validate a US ABA routing number (routing transit number, RTN): 9-digit structure, the ABA 3-7-1 check digit (mod 10) and the Federal Reserve routing symbol / district. The US counterpart of IBAN validation. Runs locally, no network call.',
    inputSchema: { routingNumber: z.string().describe('The 9-digit ABA routing number to validate, e.g. 111000025') },
  },
  async ({ routingNumber }: { routingNumber: string }) => {
    const result = validateAba(routingNumber);
    return {
      content: [
        { type: 'text' as const, text: JSON.stringify(result, null, 2) },
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

// Canadian routing number: the same two numbers in the forms a cheque, a payment file and a message want.
//
// 🔴 The verdict is "well-formed", never "valid": no Canadian number carries a check digit. The description
// says it so that a model does not conclude that the number exists.
server.registerTool(
  'validate_canadian_routing',
  {
    description:
      'Read a Canadian routing number and write it in every other form: the 9 digits of payment files (0 + institution + transit), '
      + 'transit-institution as printed on a cheque, and //CC for field 57 of a SWIFT MT message. In ISO 20022 the same 9 digits go '
      + 'in ClrSysMmbId/MmbId with ClrSysId/Cd = CACPA. Accepts any of these forms, one number or a list with one number per line. '
      + 'Runs locally, no network call. IMPORTANT: Canadian routing numbers have NO check digit, so "well-formed" only describes the '
      + 'form: it does NOT prove that the number exists. Eight digits without a separator can be read in two ways, and both are returned. '
      + 'Do not use the US ABA check (validate_aba) on a Canadian number.',
    inputSchema: { numbers: z.string().describe('One number, or several with one per line, e.g. 01722-050, 005001722 or //CC005001722') },
  },
  async ({ numbers }: { numbers: string }) => {
    const { results, total } = validateCanadianRoutingList(numbers);
    // The limits are the same for every line: said once, not a thousand times.
    const lines = results.map(({ notChecked: _, ...result }) => result);
    return {
      content: [
        { type: 'text' as const, text: JSON.stringify({ results: lines, total, notChecked: canadianRoutingNotChecked('en') }, null, 2) },
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

// US EIN and ITIN: the form, and what the IRS publishes about the prefix of an EIN or the range of an ITIN.
//
// 🔴 The verdict is "well-formed", never "valid": none of the IRS documents read defines a check digit. The
// description says it, and says that social security numbers are not checked, so that a model concludes
// neither that the number exists nor anything about an SSN.
server.registerTool(
  'validate_us_tax_id',
  {
    description:
      'Read a US EIN (employer identification number, written XX-XXXXXXX) or ITIN (individual taxpayer identification number, '
      + 'nine digits starting with 9, written XXX-XX-XXXX) and say which form it has, against the IRS documents: for an EIN, '
      + 'whether its two-digit prefix is in the IRS list of valid prefixes and which IRS campus or other location the IRS links to it '
      + '(page "Valid EINs", updated 4 November 2026); for an ITIN, whether its fourth and fifth digits are in 50-65, 70-88, 90-92 or '
      + '94-99 (IRS Publication 1915, Rev. 12-2025). One number, or a list with one number per line. Runs locally, no network call. '
      + 'IMPORTANT: none of the IRS documents read defines a check digit, so "well-formed" only describes the form: it does NOT prove '
      + 'that the number was assigned, whom it belongs to, or that an ITIN is still in force. Nine digits without a dash that start '
      + 'with 9 can be both an EIN and an ITIN, and both readings are returned. Social security numbers are NOT checked: of a number '
      + 'grouped XXX-XX-XXXX that does not start with 9, the tool only says that it is not an ITIN.',
    inputSchema: { numbers: z.string().describe('One number, or several with one per line, e.g. 12-3456789, 900-70-0000 or 900700000') },
  },
  async ({ numbers }: { numbers: string }) => {
    const { results, total } = validateUsTaxIdList(numbers);
    // The limits are the same for every line: said once, not a thousand times.
    const lines = results.map(({ notChecked: _, ...result }) => result);
    return {
      content: [
        { type: 'text' as const, text: JSON.stringify({ results: lines, total, notChecked: usTaxIdNotChecked('en') }, null, 2) },
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

// LEI validation (ISO 17442) — structure + ISO/IEC 7064 MOD 97-10 check digits.
//
// La description dit explicitement ce que l'outil NE prouve PAS. C'est délibéré : un
// modèle qui lit « LEI valide » conclura que l'entité existe, ce qui est faux. Le
// résultat porte d'ailleurs toujours son champ `notChecked`.
server.registerTool(
  'validate_lei',
  {
    description:
      'Validate a Legal Entity Identifier (LEI, ISO 17442): 20-character structure and the check digits '
      + '(ISO/IEC 7064 MOD 97-10, the same scheme as the IBAN). Returns the LOU prefix, the entity part and, '
      + 'when the checksum fails, the expected check digits. Runs locally — no network call. '
      + 'IMPORTANT: a valid checksum only proves the code has no typo. It does NOT prove the LEI exists, '
      + 'which entity it belongs to, or whether it is still active (a LEI must be renewed yearly and can be '
      + 'LAPSED, RETIRED or ANNULLED). Those require the GLEIF Global LEI Repository, an online lookup.',
    inputSchema: { lei: z.string().describe('The 20-character LEI to validate, e.g. 9845006A9BFH66B53A18') },
  },
  async ({ lei }: { lei: string }) => {
    const result = validateLei(lei);

    return {
      content: [
        { type: 'text' as const, text: JSON.stringify(result, null, 2) },
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

server.registerTool(
  'validate_creditor_id',
  {
    description:
      'Validate a SEPA Creditor Identifier (ICS / CI) - the identifier that appears in <CdtrSchmeId> of a pain.008 direct debit and on every mandate. Checks the ISO 7064 MOD 97-10 check digits and returns the country, the Creditor Business Code, the national part and, when the checksum fails, the check digits that were expected. THE SUBTLETY THAT BREAKS NAIVE IMPLEMENTATIONS: the Creditor Business Code (positions 5-7, ZZZ when unused) is EXCLUDED from the check-digit calculation - FR72ZZZ123456 and FR72ABC123456 carry the SAME key. Treating the ICS like an IBAN rejects every creditor that uses a custom business code, i.e. precisely the large issuers. Source: EPC262-08 (Creditor Identifier Overview), cross-checked against the Deutsche Bundesbank. A correct checksum only proves the identifier has no typo - it does not prove it was ever issued. Runs locally, no network call.',
    inputSchema: { ics: z.string().describe('The SEPA Creditor Identifier, e.g. FR72ZZZ123456') },
  },
  async ({ ics }: { ics: string }) => ({
    content: [
      { type: 'text' as const, text: JSON.stringify(validateCreditorId(ics), null, 2) },
      { type: 'text' as const, text: ATTRIBUTION },
    ],
  }),
);

server.registerTool(
  'validate_portugal_qr',
  {
    description:
      'Decode and validate the QR code carried by every Portuguese invoice issued by certified software, and the ATCUD it contains. Sources: the Autoridade Tributaria technical specification (Codigo QR, v1.1) and Portaria 195/2020. Checks the field structure (A to S, in the prescribed order, with their maximum lengths), the amount format (two decimals, dot separator, euro), the document identifier form, the link between the ATCUD sequence number and the document number, the issuer NIF check digit, and the two arithmetic identities the specification implies: total taxes = VAT of the tax spaces + stamp duty, and document total = taxable bases + non-taxed amounts + taxes. Verified against the seven official examples of the specification. TWO THINGS A NAIVE VALIDATOR GETS WRONG: the buyer tax number is only Portuguese when field C is PT (official example 5 carries a FRENCH number, and the field is 30 characters wide precisely for that); and the ATCUD validation-code character set is reported as a WARNING, never an error, because the tax authority publishes a counter-example in its own FAQ. HONEST SCOPE: the ATCUD has NO check digit at all - the validation code is assigned by the tax authority, so no offline tool can say whether it is genuine; the hash (Q) and the software certificate number (R) cannot be verified offline either. Runs locally, no network call.',
    inputSchema: { payload: z.string().describe('The text decoded from the QR code, starting with A:') },
  },
  async ({ payload }: { payload: string }) => ({
    content: [
      { type: 'text' as const, text: JSON.stringify(validatePortugalQr(payload), null, 2) },
      { type: 'text' as const, text: ATTRIBUTION },
    ],
  }),
);

server.registerTool(
  'validate_pix',
  {
    description:
      'Decode and validate a Brazilian Pix payment QR code (BR Code). Sources: the Banco Central do Brasil manuals (Manual do BR Code, and Manual de Padroes para Iniciacao do Pix). Parses the TLV structure and checks the CRC-16 (CCITT-FALSE, polynomial 0x1021, initial value 0xFFFF) - the only field that proves the payload has not been altered; the implementation reproduces the five CRCs of the five official BCB examples. Also checks the payload format indicator, the initiation method, the currency (986 = BRL), the country, the merchant name and city lengths, the amount format, the transaction identifier, and the Pix template itself (the br.gov.bcb.pix GUI, matched case-insensitively): a QR code is either STATIC (it carries the key) or DYNAMIC (it carries a URL) - the two are exclusive - or RECURRING, in which case the URL lives in template 80 and the Pix template may carry only the GUI. When the key is a CPF or a CNPJ, the mod-11 check digits are verified - INCLUDING the ALPHANUMERIC CNPJ introduced in 2026, whose check digits are computed on ASCII minus 48: a digits-only implementation does not merely miss those numbers, it REJECTS them, although they are lawfully issued. HONEST SCOPE: whether the key is registered in the central bank DICT directory, and the JSON payload of a dynamic QR code, cannot be checked offline - reading the latter would mean calling the URL, so the data would leave the machine. Runs locally, no network call.',
    inputSchema: { payload: z.string().describe('The text decoded from the QR code, starting with 000201') },
  },
  async ({ payload }: { payload: string }) => ({
    content: [
      { type: 'text' as const, text: JSON.stringify(validatePixBrCode(payload), null, 2) },
      { type: 'text' as const, text: ATTRIBUTION },
    ],
  }),
);

// Generate a camt.053 test bank statement from a SEPA pain.001 / pain.008 file.
server.registerTool(
  'generate_camt_test',
  {
    description:
      'Generate a valid camt.053 test bank statement from a SEPA pain.001 (credit transfer) or pain.008 (direct debit) file. Returns the camt.053 XML — ideal test data for reconciliation. Runs locally, no network call.',
    inputSchema: {
      xml: z.string().describe('The SEPA pain.001 or pain.008 XML content'),
      openingBalance: z.number().optional().describe('Opening balance of the statement (default 0)'),
    },
  },
  async ({ xml, openingBalance }: { xml: string; openingBalance?: number }) => {
    const parsed = parseSepaForStatement(xml);
    if (!parsed.ok) {
      return {
        isError: true,
        content: [
          { type: 'text' as const, text: JSON.stringify({ error: parsed.error }, null, 2) },
          { type: 'text' as const, text: ATTRIBUTION },
        ],
      };
    }
    const camt = generateCamt053(parsed.data, { openingBalance });
    return {
      content: [
        { type: 'text' as const, text: camt },
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

// Convert a legacy SWIFT MT940 statement to an ISO 20022 camt.053 XML document.
registerValidator(
  'validate_fedwire',
  'Validate a Fedwire Funds Service ISO 20022 message (the USD real-time gross settlement system of the Federal Reserve, live on ISO 20022 since 14 July 2025). Accepts a bare <Document> or an envelope carrying <AppHdr> + <Document>, and validates each half against its OFFICIAL ISO 20022 XSD: head.001.001.03 for the business application header, and pacs.008.001.08, pacs.009.001.08, pacs.004.001.10, pacs.028.001.03, camt.056.001.08 or camt.029.001.09 for the payment. On top of the schema it checks the postal address format against the Federal Reserve\'s published timetable, for ALL parties and agents — the release first planned for 16 November 2026 was rescheduled to 22 November 2027, from which the hybrid address (town name + country, at most two free-text lines) is accepted, and the removal of the fully unstructured address has no date yet, so both are reported as warnings — triggered by the settlement date carried by the message, never by the current date; the ABA 3-7-1 check digit of every USABA routing number; and that the MsgDefIdr of the header names the message it actually encloses. From the Federal Reserve\'s public FAQ on its ISO 20022 format: a pacs.008, pacs.009 or pacs.004 without its UETR (PmtId/UETR, OrgnlUETR in a return) is an ERROR; a header carrying the service routing number 021151080 in neither From nor To, and a file over 25,000 characters, are WARNINGS. IMPORTANT: the rest of the Fedwire Usage Guidelines (LclInstrm codes, settlement method) live on Swift MyStandards behind a login and are NOT checked — the response lists what was skipped under `notCheckedOffline`. This tool cannot tell you whether Fedwire would accept a message; it tells you whether it is schema-valid and passes the checks that can be sourced publicly. Runs locally, no network call.',
  validateFedwireLocal,
);

server.registerTool(
  'read_mt103',
  {
    description:
      'Decode a SWIFT MT103 (Single Customer Credit Transfer) and return it as structured JSON: the five SWIFT blocks (basic header, application header, user header with the UETR, text block, trailer), every field of block 4 with a plain-language label, and the parsed parties (ordering customer, ordering institution, account with institution, beneficiary — account and BIC kept apart). Checks the mandatory fields (:20:, :23B:, :32A:, :50a:, :59a:, :71A:), the format of :32A:, the OUR/SHA/BEN closed list of :71A:, the mod-97 check digits of an IBAN beneficiary, the format of option-A BICs, and the version-4 UUID form of the UETR. Field specifications are sourced from the European Central Bank TARGET2 UDFS Book 1 (public, free). IMPORTANT: the SWIFT Network Validated Rules (C1-C18) are in the SWIFT User Handbook, which is not freely available, and are NOT checked; TARGET2-specific restrictions are deliberately NOT applied, because they would reject valid messages sent over other rails. Context: the MT/ISO 20022 coexistence on CBPR+ ended 22 November 2025, so MT103 is retired for cross-border interbank traffic and replaced by pacs.008 — but it remains in wide domestic, bank-to-corporate and host-to-host use. Runs locally, no network call.',
    inputSchema: { content: z.string().describe('The raw MT103 message (SWIFT blocks {1:}{2:}{3:}{4:}{5:}, or a bare text block starting with :20:)') },
  },
  async ({ content }: { content: string }) => {
    const file = new File([content], 'input.txt', { type: 'text/plain' });
    const res = await parseMt103(file);
    if (!res.ok) {
      return {
        isError: true,
        content: [
          { type: 'text' as const, text: JSON.stringify({ error: res.error }, null, 2) },
          { type: 'text' as const, text: ATTRIBUTION },
        ],
      };
    }
    return {
      content: [
        { type: 'text' as const, text: JSON.stringify(res.data, null, 2) },
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

server.registerTool(
  'convert_mt940',
  {
    description:
      'Convert a legacy SWIFT MT940 bank statement (Customer Statement Message) to an ISO 20022 camt.053.001.02 XML statement. camt.053 is the ISO 20022 equivalent of MT940; each bank decides when it stops delivering MT940. Parses the balances and transactions, checks that opening balance + turnover = closing balance, and returns the camt.053 XML with the real balances and mixed debit/credit entries (RC/RD reversals handled). If the file contains several statements, only the first is converted. Runs locally, no network call.',
    inputSchema: { content: z.string().describe('The raw MT940 file content (SWIFT tags :20:, :25:, :60F:, :61:, :86:, :62F:)') },
  },
  async ({ content }: { content: string }) => {
    const file = new File([content], 'input.sta', { type: 'text/plain' });
    const res = await parseMt940(file);
    if (!res.ok) {
      return {
        isError: true,
        content: [
          { type: 'text' as const, text: JSON.stringify({ error: res.error }, null, 2) },
          { type: 'text' as const, text: ATTRIBUTION },
        ],
      };
    }
    // Use a fixed generation timestamp so the tool is deterministic for the same
    // input (the CreDtTm is a generation stamp, not statement data).
    const camt = mt940ToCamt053(res.data.statements[0], '1970-01-01T00:00:00Z');
    const warnings = res.data.warnings;
    return {
      content: [
        { type: 'text' as const, text: camt },
        ...(warnings.length
          ? [{ type: 'text' as const, text: 'Warnings:\n' + warnings.map((w) => '- ' + w).join('\n') }]
          : []),
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

// Convert a BAI2 cash-management file to an ISO 20022 camt.053 XML document.
server.registerTool(
  'convert_bai2',
  {
    description:
      'Convert a BAI2 (Bank Administration Institute, version 2) cash-management bank statement — the dominant US/Canada statement format, the North-American counterpart of SWIFT MT940 — to an ISO 20022 camt.053.001.02 XML statement. Parses the 01/02/03/16/88 record hierarchy, infers debit/credit direction from the numeric type code (100–399 credit, 400–699 debit), scales integer minor-unit amounts by the currency, checks that opening ledger balance (010) + turnover = closing ledger balance (015), and returns the camt.053 XML with the real balances and mixed debit/credit entries. If the file contains several accounts, only the first is converted. Runs locally, no network call.',
    inputSchema: { content: z.string().describe('The raw BAI2 file content (comma-delimited records: 01 file header, 02 group, 03 account, 16 transaction, 88 continuation)') },
  },
  async ({ content }: { content: string }) => {
    const file = new File([content], 'input.bai', { type: 'text/plain' });
    const res = await parseBai2(file);
    if (!res.ok) {
      return {
        isError: true,
        content: [
          { type: 'text' as const, text: JSON.stringify({ error: res.error }, null, 2) },
          { type: 'text' as const, text: ATTRIBUTION },
        ],
      };
    }
    const firstGroup = res.data.groups.find((g) => g.accounts.length > 0);
    const firstAccount = firstGroup?.accounts[0];
    if (!firstGroup || !firstAccount) {
      return {
        isError: true,
        content: [
          { type: 'text' as const, text: JSON.stringify({ error: 'No account found in the BAI2 file.' }, null, 2) },
          { type: 'text' as const, text: ATTRIBUTION },
        ],
      };
    }
    // Fixed generation timestamp so the tool is deterministic for the same input
    // (the CreDtTm is a generation stamp, not statement data).
    const camt = bai2ToCamt053(firstAccount, firstGroup, res.data, '1970-01-01T00:00:00Z');
    const warnings = res.data.warnings;
    return {
      content: [
        { type: 'text' as const, text: camt },
        ...(warnings.length
          ? [{ type: 'text' as const, text: 'Warnings:\n' + warnings.map((w) => '- ' + w).join('\n') }]
          : []),
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

// ─── CODA (Belgium, Febelfin) ────────────────────────────────────────────────
// Fixed generation timestamp so the converters are deterministic for the same
// input (the CreDtTm is a generation stamp, not statement data).
const FIXED_TIMESTAMP = '1970-01-01T00:00:00Z';

server.registerTool(
  'validate_coda',
  {
    description:
      'Validate and read a Belgian CODA bank statement ("Coded statement of account", the Febelfin standard, version 2.8 — the Belgian counterpart of SWIFT MT940, US BAI2 and ISO 20022 camt.053). Parses the fixed-width 128-character record hierarchy (0 header, 1 old balance, 2.1/2.2/2.3 movements, 3.1/3.2/3.3 information, 8 new balance, 4 free communication, 9 trailer), decodes the 8-character transaction codes and the explicit debit/credit sign, and handles the 3-decimal amounts. Checks the trailer control totals and record count (record 9), the accounting identity (old balance ± booked movements = new balance) and — uniquely — the CHECK DIGITS of the Belgian structured communication (+++123/4567/89012+++, mod 97, communication types 101 and 102) and of the ISO 11649 "RF" structured creditor reference (mod 97-10, type 100): a wrong reference is the single most common reason a Belgian payment is never matched to its invoice, and no other free CODA validator verifies it. Returns the balances, the booked movements, the counterparties and every warning as JSON. Runs locally, no network call.',
    inputSchema: {
      content: z
        .string()
        .describe('The raw CODA file content (fixed-width, 128-character records starting with 0, 1, 2, 3, 4, 8 or 9)'),
    },
  },
  async ({ content }: { content: string }) => {
    const file = new File([content], 'input.cod', { type: 'text/plain' });
    const res = await parseCoda(file);
    if (!res.ok) {
      return {
        isError: true,
        content: [
          { type: 'text' as const, text: JSON.stringify({ error: res.error }, null, 2) },
          { type: 'text' as const, text: ATTRIBUTION },
        ],
      };
    }
    const result = {
      // A CODA file that parses is structurally a CODA file; the warnings are what
      // say whether it is a COHERENT one (control totals, balances, check digits).
      valid: res.data.warnings.length === 0,
      statementCount: res.data.statements.length,
      warnings: res.data.warnings,
      statements: res.data.statements.map((st) => {
        const booked = st.transactions.filter((t) => !t.isDetail);
        const sum = (dir: 'credit' | 'debit') =>
          booked.filter((t) => t.creditDebit === dir).reduce((s, t) => s + t.amount, 0);
        return {
          sequenceNumber: st.sequenceNumber,
          accountNumber: st.accountNumber,
          currency: st.currency,
          accountHolder: st.accountHolder,
          bic: st.bic,
          creationDate: st.creationDate,
          isDuplicate: st.isDuplicate,
          oldBalance: st.oldBalance,
          newBalance: st.newBalance,
          totals: {
            bookedMovements: booked.length,
            detailRecords: st.transactions.length - booked.length,
            creditTotal: Number(sum('credit').toFixed(3)),
            debitTotal: Number(sum('debit').toFixed(3)),
          },
          trailer: st.trailer,
          freeCommunications: st.freeCommunications,
          transactions: booked.map((t) => ({
            sequence: t.sequence,
            bankReference: t.bankReference,
            creditDebit: t.creditDebit,
            amount: t.amount,
            currency: t.currency,
            valueDate: t.valueDate,
            entryDate: t.entryDate,
            transactionCode: t.transactionCode,
            familyLabel: t.familyLabel,
            isCorrection: t.isCorrection,
            structured: t.structured,
            structuredType: t.structuredType,
            communication: t.communication,
            information: t.information,
            counterpartyName: t.counterpartyName,
            counterpartyAccount: t.counterpartyAccount,
            counterpartyBic: t.counterpartyBic,
            returnReasonCode: t.returnReasonCode,
          })),
        };
      }),
    };
    return {
      content: [
        { type: 'text' as const, text: JSON.stringify(result, null, 2) },
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

server.registerTool(
  'convert_coda',
  {
    description:
      'Convert a Belgian CODA bank statement (Febelfin "Coded statement of account", version 2.8, fixed-width 128-character records) to an ISO 20022 camt.053.001.02 XML statement. Parses the 0/1/2/3/8/4/9 record hierarchy, reads the explicit debit/credit sign and the 3-decimal amounts, keeps only the booked movements (type 2.1 records with detail number 0000 — summing the detail records would double-count them), reconciles old balance ± movements = new balance, and returns the camt.053 XML with the real balances, the counterparty names/accounts and the remittance information. If the file contains several logical CODA files (one per account), only the first is converted. Runs locally, no network call.',
    inputSchema: {
      content: z
        .string()
        .describe('The raw CODA file content (fixed-width, 128-character records)'),
    },
  },
  async ({ content }: { content: string }) => {
    const file = new File([content], 'input.cod', { type: 'text/plain' });
    const res = await parseCoda(file);
    if (!res.ok) {
      return {
        isError: true,
        content: [
          { type: 'text' as const, text: JSON.stringify({ error: res.error }, null, 2) },
          { type: 'text' as const, text: ATTRIBUTION },
        ],
      };
    }
    const camt = codaToCamt053(res.data.statements[0], FIXED_TIMESTAMP);
    const warnings = res.data.warnings;
    return {
      content: [
        { type: 'text' as const, text: camt },
        ...(warnings.length
          ? [{ type: 'text' as const, text: 'Warnings:\n' + warnings.map((w) => '- ' + w).join('\n') }]
          : []),
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

// ─── CFONB 120 / AFB120 (France) ─────────────────────────────────────────────

server.registerTool(
  'validate_cfonb',
  {
    description:
      'Validate and read a French CFONB 120-character bank statement ("Relevé de compte sur support informatique", also called AFB120 — the French counterpart of Belgian CODA, SWIFT MT940, US BAI2 and ISO 20022 camt.053). Parses the fixed-width 120-character records (01 old balance, 04 movement, 05 supplement, 07 new balance) and correctly decodes the two traps of the format: the sign of the amount is OVERPUNCHED on its last character (COBOL zoned decimal — credit "{" and A-I, debit "}" and J-R), so reading that character as a digit both loses the sign and corrupts the last digit; and the number of decimals is a FIELD OF THE FILE (position 20), not a property of the currency. Decodes the SEPA data carried by the 05 records through their 3-letter qualifiers (LIB, MMO, NPY, IPY, NBE, IBE, LCC, LC2, LCS, RCN, REF, CBE, CPY, RUM…): payer and beneficiary, end-to-end reference, mandate reference (RUM) and sequence type, structured and unstructured remittance information, original amount and exchange rate. Checks the accounting identity the CFONB itself requires (§1 rule 2, in our words: the closing balance must equal the opening balance plus every credit and minus every debit of the statement) — which is also what catches an amount whose sign was written as a plain digit. Returns the balances, the movements and every warning as JSON. Runs locally, no network call.',
    inputSchema: {
      content: z
        .string()
        .describe('The raw CFONB 120 / AFB120 file content (fixed-width, 120-character records starting with 01, 04, 05 or 07)'),
    },
  },
  async ({ content }: { content: string }) => {
    const file = new File([content], 'input.cfonb', { type: 'text/plain' });
    const res = await parseCfonb(file);
    if (!res.ok) {
      return {
        isError: true,
        content: [
          { type: 'text' as const, text: JSON.stringify({ error: res.error }, null, 2) },
          { type: 'text' as const, text: ATTRIBUTION },
        ],
      };
    }
    const result = {
      valid: res.data.warnings.length === 0,
      statementCount: res.data.statements.length,
      warnings: res.data.warnings,
      statements: res.data.statements.map((st) => {
        const f = 10 ** st.decimals;
        const sum = (dir: 'credit' | 'debit') =>
          st.transactions
            .filter((t) => t.creditDebit === dir)
            .reduce((s, t) => s + Math.round(t.amount * f), 0) / f;
        return {
          bankCode: st.bankCode,
          branchCode: st.branchCode,
          accountNumber: st.accountNumber,
          currency: st.currency,
          decimals: st.decimals,
          oldBalance: st.oldBalance,
          newBalance: st.newBalance,
          totals: {
            movements: st.transactions.length,
            creditTotal: sum('credit'),
            debitTotal: sum('debit'),
          },
          transactions: st.transactions.map((t) => ({
            operationCode: t.operationCode,
            operationLabel: t.operationLabel,
            creditDebit: t.creditDebit,
            amount: t.amount,
            currency: t.currency,
            bookingDate: t.bookingDate,
            valueDate: t.valueDate,
            label: t.label,
            entryNumber: t.entryNumber,
            reference: t.reference,
            rejectReasonCode: t.rejectReasonCode,
            unavailable: t.unavailable,
            supplementary: t.supplementary,
          })),
        };
      }),
    };
    return {
      content: [
        { type: 'text' as const, text: JSON.stringify(result, null, 2) },
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

server.registerTool(
  'convert_cfonb',
  {
    description:
      'Convert a French CFONB 120-character bank statement ("Relevé de compte sur support informatique", also called AFB120) to an ISO 20022 camt.053.001.02 XML statement. Parses the 01/04/05/07 fixed-width records, decodes the overpunched sign carried by the last character of each amount (COBOL zoned decimal: "{" and A-I = credit, "}" and J-R = debit) and the number of decimals declared by the file itself at position 20, lifts the SEPA data of the 05 supplement records (payer, beneficiary, end-to-end reference, mandate reference, remittance information) into the camt.053 entries, and reconciles old balance ± movements = new balance. The account is emitted as a domestic identifier, never as a reconstructed IBAN: the CFONB 120 carries the bank code, the branch code and the account number but NOT the RIB key, so an IBAN could only be guessed. If the file contains several statements, only the first is converted. Runs locally, no network call.',
    inputSchema: {
      content: z
        .string()
        .describe('The raw CFONB 120 / AFB120 file content (fixed-width, 120-character records)'),
    },
  },
  async ({ content }: { content: string }) => {
    const file = new File([content], 'input.cfonb', { type: 'text/plain' });
    const res = await parseCfonb(file);
    if (!res.ok) {
      return {
        isError: true,
        content: [
          { type: 'text' as const, text: JSON.stringify({ error: res.error }, null, 2) },
          { type: 'text' as const, text: ATTRIBUTION },
        ],
      };
    }
    const camt = cfonbToCamt053(res.data.statements[0], FIXED_TIMESTAMP);
    const warnings = res.data.warnings;
    return {
      content: [
        { type: 'text' as const, text: camt },
        ...(warnings.length
          ? [{ type: 'text' as const, text: 'Warnings:\n' + warnings.map((w) => '- ' + w).join('\n') }]
          : []),
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

// Canadian CPA Standard 005 / AFT payment file (fixed-width 1464-character records).
server.registerTool(
  'validate_cpa005',
  {
    description:
      'Validate a Canadian CPA Standard 005 AFT payment file (also called EFT 1464) — the format Canadian banks use for direct deposits and pre-authorised debits. Records are 1464 characters: a 24-character prefix plus six 240-character segments, so one record carries up to six transactions. Checks the record types (A header, C credit, D debit, E/F error corrections, I/J returns, Z trailer), the logical record count, the origination control data repeated on every record, the FOUR separate pairs of control totals in the Z trailer (error corrections are never folded into the debit/credit totals), the 0YYDDD Julian dates, and the transaction and 900-series return reason codes of CPA Standard 007. Also reads Notice of Change files (U/S/V records). Note: a Canadian routing number has NO check digit — unlike the US ABA number — so only its shape is validated, never an invented checksum. Runs locally, no network call.',
    inputSchema: { content: z.string().describe('The raw CPA-005 / AFT file content (fixed-width, 1464-character records)') },
  },
  async ({ content }: { content: string }) => {
    const res = parseCpa005Text(content);
    if (!res.ok) {
      return {
        isError: true,
        content: [
          { type: 'text' as const, text: JSON.stringify({ error: res.error }, null, 2) },
          { type: 'text' as const, text: ATTRIBUTION },
        ],
      };
    }
    const result = {
      isValid: res.errors.length === 0,
      errors: res.errors,
      warnings: res.warnings,
      summary: res.data,
    };
    return {
      content: [
        { type: 'text' as const, text: JSON.stringify(result, null, 2) },
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

// EPC QR code (SCT QR) — the "scan to pay" square on European invoices.
server.registerTool(
  'validate_epc_qr',
  {
    description:
      'Decode and validate the payload of an EPC QR code (EPC069-12 v3.1) — the "scan to pay" QR code printed on European invoices for a SEPA credit transfer. Checks the twelve-line structure, the BIC (mandatory in version 001, conditional in 002), the beneficiary IBAN (mod-97), the euro amount bounds, the ISO 11649 creditor reference check digits, the mutual exclusivity of the structured reference and the unstructured message, and the 331-BYTE payload cap (bytes of the declared character set, not characters). Runs locally, no network call.',
    inputSchema: { payload: z.string().describe('The raw EPC QR code payload, starting with the service tag BCD') },
  },
  async ({ payload }: { payload: string }) => {
    const result = decodeEpcQr(payload);
    return {
      content: [
        { type: 'text' as const, text: JSON.stringify(result, null, 2) },
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

server.registerTool(
  'generate_epc_qr',
  {
    description:
      'Build the payload of an EPC QR code (EPC069-12 v3.1) for a SEPA credit transfer, and validate it on the way. Returns the payload text to encode into a QR code (error correction level M). Use version 002 to omit the BIC; version 001 requires it. The amount is written as EUR followed by the value (e.g. EUR12.30), between 0.01 and 999999999.99. A structured creditor reference and an unstructured message are mutually exclusive. Runs locally, no network call.',
    inputSchema: {
      name: z.string().describe('Beneficiary name (max 70 characters)'),
      iban: z.string().describe('Beneficiary IBAN'),
      amount: z.string().optional().describe('Amount, written as EUR followed by the value, e.g. EUR12.30. Omit to let the payer choose.'),
      bic: z.string().optional().describe('Beneficiary BIC — mandatory in version 001'),
      version: z.enum(['001', '002']).optional().describe('001 (BIC mandatory) or 002 (BIC conditional). Default 002.'),
      remittanceStructured: z.string().optional().describe('Structured creditor reference, e.g. an ISO 11649 RF reference (max 35)'),
      remittanceUnstructured: z.string().optional().describe('Unstructured message (max 140) — exclusive with the structured reference'),
      purpose: z.string().optional().describe('ISO 20022 purpose code, max 4 characters, e.g. GDDS'),
      information: z.string().optional().describe('Beneficiary-to-originator information (max 70)'),
    },
  },
  async (args: {
    name: string; iban: string; amount?: string; bic?: string;
    version?: '001' | '002'; remittanceStructured?: string;
    remittanceUnstructured?: string; purpose?: string; information?: string;
  }) => {
    const data = {
      ...EMPTY_EPC,
      version: args.version ?? ('002' as const),
      characterSet: '1',
      bic: args.bic ?? '',
      name: args.name,
      iban: args.iban,
      amount: args.amount ?? '',
      purpose: args.purpose ?? '',
      remittanceStructured: args.remittanceStructured ?? '',
      remittanceUnstructured: args.remittanceUnstructured ?? '',
      information: args.information ?? '',
    };
    const result = encodeEpcQr(data);
    return {
      content: [
        { type: 'text' as const, text: JSON.stringify({ ...result, payload: buildEpcPayload(data) }, null, 2) },
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

// Swiss QR-bill (QR-Rechnung / QR-facture).
server.registerTool(
  'validate_swiss_qr',
  {
    description:
      'Decode and validate the payload of a Swiss QR-bill (Swiss QR Code, SIX Implementation Guidelines). Checks the 31-to-34-line structure, the fixed values (SPC / 0200 / 1 / EPD trailer), the CH or LI IBAN, the currency (CHF or EUR only), and above all the ACCOUNT/REFERENCE PAIRING that the guidelines require a decoder to verify: a QR-IBAN (an IBAN whose institution ID, positions 5-9, falls between 30000 and 31999) REQUIRES a QRR reference, while a standard IBAN forbids one and takes SCOR (ISO 11649) or NON. Verifies the recursive modulo-10 check digit of the QR reference and the mod-97 check digits of an RF creditor reference. Knows that a bill of exactly 0.00 carrying a "do not use for payment" message is a legitimate notification, not an error. Applies Implementation Guidelines 2.4 by default (in force since 14 November 2026: QR-IBAN and QR reference are CHF-only); pass spec 2.3 for the previous rules, which stay valid until November 2027. Runs locally, no network call.',
    inputSchema: {
      payload: z.string().describe('The raw Swiss QR Code payload, starting with SPC'),
      spec: z.enum(['2.3', '2.4']).optional().describe('Which Implementation Guidelines to apply. Default 2.4 (in force since 14 November 2026); 2.3 stays valid until November 2027.'),
    },
  },
  async ({ payload, spec }: { payload: string; spec?: '2.3' | '2.4' }) => {
    const result = decodeSwissQr(payload, spec ?? '2.4');
    return {
      content: [
        { type: 'text' as const, text: JSON.stringify(result, null, 2) },
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

// ─── camt.053 → MT940 / CSV ──────────────────────────────────────────────────
// The other direction: every other converter here points AT camt.053. This one
// serves the case where the bank delivers camt.053 and the ERP or accounting
// software only reads MT940.

server.registerTool(
  'convert_camt_to_mt940',
  {
    description:
      'Convert an ISO 20022 camt.053 bank statement to SWIFT MT940 text — the reverse of the usual direction, for ERP and accounting systems that cannot read camt XML. Emits :20:/:25:/:28C:/:60F:/:61:/:86:/:62F: (and :64: when the statement carries a closing available balance), one block per statement in the file. Preserves opening and closing balances with their sign, value and booking dates, the customer reference (from EndToEndId) and bank reference (from AcctSvcrRef), and marks reversals with the MT940 RC/RD marks. IMPORTANT LIMITS, which are reported as warnings rather than hidden: only BOOKed entries are emitted (MT940 has no way to express a pending entry, so including one would claim money moved); text is folded into the SWIFT character set, so accents are stripped ("Société Générale" becomes "Societe Generale") and the camt.053 keeps the originals; references are cut to the MT940 limit of 16 characters where camt.053 allows 35. Only camt.053 converts — camt.052 (intraday report) and camt.054 (notification) carry no opening/closing balance pair and are refused rather than given invented balances. Runs locally, no network call.',
    inputSchema: {
      content: z.string().describe('The raw camt.053 XML content'),
    },
  },
  async ({ content }: { content: string }) => {
    const read = readCamt(content);
    if (!read.ok) {
      return {
        isError: true,
        content: [
          { type: 'text' as const, text: JSON.stringify({ error: read.error }, null, 2) },
          { type: 'text' as const, text: ATTRIBUTION },
        ],
      };
    }
    const res = camtToMt940(read.data);
    if (!res.ok) {
      return {
        isError: true,
        content: [
          { type: 'text' as const, text: JSON.stringify({ error: res.error }, null, 2) },
          { type: 'text' as const, text: ATTRIBUTION },
        ],
      };
    }
    return {
      content: [
        { type: 'text' as const, text: res.text },
        ...(res.warnings.length
          ? [{ type: 'text' as const, text: 'Warnings:\n' + res.warnings.map((w) => '- ' + w).join('\n') }]
          : []),
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

server.registerTool(
  'convert_camt_to_csv',
  {
    description:
      'Flatten an ISO 20022 camt.052, camt.053 or camt.054 into CSV — one row per entry, for Excel, an import mapping or a reconciliation script. Columns: statement, account, booking date, value date, direction, amount, currency, counterparty, counterparty IBAN, end-to-end ID, bank reference, status, reversal, bank transaction code, description. Every statement in a multi-statement file is included. Amounts follow the currency\'s own minor unit (JPY has no decimals, KWD has three) rather than a hardcoded two. Unlike the MT940 conversion this keeps pending (PDNG) entries, because CSV has a status column and can say so. Cells are guarded against spreadsheet formula injection. Runs locally, no network call.',
    inputSchema: {
      content: z.string().describe('The raw camt.052/053/054 XML content'),
      delimiter: z.enum([';', ',']).optional().describe("Column separator. ';' (default) suits Excel in most of Europe; ',' is the RFC 4180 default."),
      decimalComma: z.boolean().optional().describe('Use a decimal comma (for Excel in fr/de/nl/it/es/pl). Ignored when the delimiter is itself a comma, which would split the amount across two columns.'),
      signedAmounts: z.boolean().optional().describe('Make debits negative instead of leaving the direction in its own column. Default false.'),
    },
  },
  async ({
    content,
    delimiter,
    decimalComma,
    signedAmounts,
  }: {
    content: string;
    delimiter?: ';' | ',';
    decimalComma?: boolean;
    signedAmounts?: boolean;
  }) => {
    const read = readCamt(content);
    if (!read.ok) {
      return {
        isError: true,
        content: [
          { type: 'text' as const, text: JSON.stringify({ error: read.error }, null, 2) },
          { type: 'text' as const, text: ATTRIBUTION },
        ],
      };
    }
    const csv = camtToCsv(read.data, { delimiter, decimalComma, signedAmounts });
    return {
      content: [
        { type: 'text' as const, text: csv },
        ...(read.data.warnings.length
          ? [{ type: 'text' as const, text: 'Warnings:\n' + read.data.warnings.map((w) => '- ' + w).join('\n') }]
          : []),
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

// ─── SEPA dates ──────────────────────────────────────────────────────────────

server.registerTool(
  'sepa_dates',
  {
    description:
      'Work out what actually happens to a SEPA payment, and when, from the EPC scheme rulebooks in force and the ECB TARGET calendar. For a direct debit due date, returns the settlement date (a due date on a closed day is NOT an error: the rulebook says settlement moves to the next Inter-PSP Business Day), the latest presentation deadline (D-1 — which applies to EVERY sequence type; the old D-5 for FRST / D-2 for RCUR split was retired in November 2016 and survives only in stale guides), the earliest presentation and latest pre-notification (both 14 CALENDAR days before the due date), the latest return settlement (5 Inter-PSP Business Days for CORE, 3 for B2B), and for CORE the refund window (8 weeks no-questions-asked, 13 months for an unauthorised transaction — B2B has no refund right for an authorised collection at all). Also reports whether TARGET is open on a date and lists a year\'s six closing days. Sources: ECB long-term TARGET calendar (14/12/2000) and EPC016-06 SDD Core Rulebook 2025 v1.2 / EPC222-07 SDD B2B 2025 v1.2 / EPC125-05 SCT 2025 v1.2 (30/09/2026). IMPORTANT: this does NOT give a credit transfer settlement date — the SCT rulebook counts in Banking Business Days (days a PSP in the relevant jurisdiction is open for customers), not on the TARGET calendar, and national bank holidays are not knowable from any free source. Bank cut-off times are likewise never asserted. Runs locally, no network call.',
    inputSchema: {
      date: z.string().describe('The date to reason about, YYYY-MM-DD. For a direct debit this is the Due Date (ReqdColltnDt).'),
      scheme: z.enum(['CORE', 'B2B']).optional().describe('Direct debit scheme. Default CORE.'),
    },
  },
  async ({ date, scheme }: { date: string; scheme?: 'CORE' | 'B2B' }) => {
    if (!isValidIsoDate(date)) {
      return {
        isError: true,
        content: [
          { type: 'text' as const, text: JSON.stringify({ error: `'${date}' is not a valid date in YYYY-MM-DD form.` }, null, 2) },
          { type: 'text' as const, text: ATTRIBUTION },
        ],
      };
    }
    if (!isDateInCalendarScope(date)) {
      return {
        isError: true,
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              { error: `The ECB long-term TARGET calendar applies from ${TARGET_CALENDAR_FROM_YEAR}. Earlier years had year-by-year calendars with additional closing days and are not covered.` },
              null,
              2,
            ),
          },
          { type: 'text' as const, text: ATTRIBUTION },
        ],
      };
    }

    const year = Number(date.slice(0, 4));
    const sdd = sddDueDateOutlook(date, scheme ?? 'CORE');
    const payload = {
      date,
      scheme: scheme ?? 'CORE',
      target: {
        open: isTargetDay(date),
        closingDay: targetClosingDayOn(date),
        closingDaysThisYear: targetClosingDays(year),
      },
      directDebit: sdd,
      // The refund right is a CORE-only feature. Showing an 8-week window on a
      // B2B collection would describe a right that does not exist — that is the
      // whole point of the B2B scheme.
      ...(scheme === 'B2B'
        ? { refund: null, refundNote: 'The B2B scheme gives no refund right for an authorised collection.' }
        : { refund: sddRefundWindow(date) }),
      creditTransfer: sctExecutionOutlook(date),
      notChecked: NOT_CHECKED,
    };

    return {
      content: [
        { type: 'text' as const, text: JSON.stringify(payload, null, 2) },
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

// ─── Bank holidays ───────────────────────────────────────────────────────────

server.registerTool(
  'bank_holidays',
  {
    description:
      `Tell whether payments settle on a given day, for one or several currencies, and find the first day open for all of them. Covers ${CALENDAR_CURRENCIES.join(', ')}: TARGET, Fedwire and FedACH, CHAPS and Bacs, SIC, Lynx and ACSS, RIX, NBO, TARGET DKK, Elixir, CERTIS, VIBER and GIRO. For each currency: settles or not, the reason, the next settlement day, every closed weekday of the year and the official source. These are the days of the payment systems, which differ from public holidays: ACH settles on Good Friday, the holidays of Scotland close neither CHAPS nor Bacs, and SIC keeps running on Swiss holidays but gives the value date of the next clearing day. A year that a source has not published is said to be unknown, never open. Fedwire is to open on weekday holidays in 2028 or 2029, with no date fixed, so its closings after 2027 are reported as not decided. Bank cut-off times are not covered. Runs locally, no network call.`,
    inputSchema: {
      date: z.string().describe('The day to check, YYYY-MM-DD.'),
      currencies: z.array(z.string()).optional().describe('ISO 4217 codes, for example ["USD", "EUR"]. All calendars when omitted.'),
    },
  },
  async ({ date, currencies }: { date: string; currencies?: string[] }) => {
    const valid = isValidIsoDate(date);
    return {
      ...(valid ? {} : { isError: true }),
      content: [
        { type: 'text' as const, text: JSON.stringify(valid ? bankHolidayReport(date, currencies) : { error: `'${date}' is not a valid date in YYYY-MM-DD form.` }, null, 2) },
        { type: 'text' as const, text: ATTRIBUTION },
      ],
    };
  },
);

async function main() {
  await server.connect(new StdioServerTransport());
  console.error('[validatefin-mcp] ready'); // stderr OK ; jamais stdout
}

main().catch((err) => {
  console.error('[validatefin-mcp] fatal', err);
  process.exit(1);
});
