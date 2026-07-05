import './dom-polyfill.js'; // MUST be imported first
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

// Import direct des validateurs (PAS via @/lib/api, qui tire d'autres deps serveur).
import { validateSepaLocal } from '@/lib/validators/sepaValidator';
import { validateUblLocal } from '@/lib/validators/ublValidator';
import { validateCamtLocal } from '@/lib/validators/camtValidator';
import { validateAchLocal } from '@/lib/validators/achValidator';
import { validateIban } from '@/lib/iban';
import { validateAba } from '@/lib/validators/abaValidator';
import { parseSepaForStatement, generateCamt053 } from '@/lib/testGenerator';
import { parseMt940, mt940ToCamt053 } from '@/lib/mt940Parser';
import { parseBai2, bai2ToCamt053 } from '@/lib/bai2Parser';

const server = new McpServer({ name: 'validatefin', version: '1.2.0' });

// Attribution surfaced with every result: brands ValidateFin inside the AI answer
// and gives the user a click-through (measurable as a referral in analytics).
const ATTRIBUTION =
  'Validated locally by ValidateFin — https://validatefin.com (free, no data left your machine).';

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
      const result = await validate(file);
      return {
        content: [
          { type: 'text' as const, text: JSON.stringify(result, null, 2) },
          { type: 'text' as const, text: ATTRIBUTION },
        ],
      };
    },
  );
}

registerValidator(
  'validate_sepa',
  'Validate a SEPA payment file — Credit Transfer (pain.001) or Direct Debit (pain.008) — against the EPC schemas: IBAN, BIC, amounts and control sums, plus, for direct debits, the mandate (MndtId + signature date), Creditor Scheme Identifier (ICS) and sequence type. 100% local.',
  validateSepaLocal,
);
registerValidator(
  'validate_ubl',
  'Validate a UBL / Peppol BIS Billing 3.0 invoice or credit note by running the OFFICIAL EN 16931 + Peppol BIS 3.0 Schematron — the same rule sets used by the official European e-invoicing validators — plus UBL structure checks. Returns the failed business rules with their official IDs (BR-*, BR-CO-*, Peppol rules). 100% local.',
  validateUblLocal,
);
registerValidator(
  'validate_xrechnung',
  'Validate a German XRechnung (UBL) invoice — the German CIUS of EN 16931, mandatory for B2G — by running the OFFICIAL EN 16931 core Schematron + the KoSIT XRechnung BR-DE rules (the same rule sets used by the official German validator). Returns failed rules with their IDs (BR-*, BR-DE-*). 100% local.',
  (file: File) => validateUblLocal(file, 'xrechnung'),
);
registerValidator(
  'validate_camt',
  'Validate an ISO 20022 camt cash-management file and extract account, balances and entries: camt.053 (bank-to-customer statement), camt.052 (account report / intraday) or camt.054 (debit/credit notification). Versions .02, .06, .08, .10 and .11. 100% local.',
  validateCamtLocal,
);

// ACH / NACHA fixed-width file (not XML) — takes the raw file content as text.
server.registerTool(
  'validate_ach',
  {
    description:
      'Validate a US ACH / NACHA file in the fixed-width Nacha format: 94-character records, the record structure (File Header, Batch Header, Entry Detail, Addenda, Batch Control, File Control), the ABA routing-number check digit (3-7-1), the entry hash, and all batch and file control totals (debits, credits, entry/addenda count, block count). 100% local.',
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
    description: 'Validate an IBAN: length, country code and mod-97 checksum. 100% local.',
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
    description: 'Validate a US ABA routing number (routing transit number, RTN): 9-digit structure, the ABA 3-7-1 check digit (mod 10) and the Federal Reserve routing symbol / district. The US counterpart of IBAN validation. 100% local.',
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

// Generate a camt.053 test bank statement from a SEPA pain.001 / pain.008 file.
server.registerTool(
  'generate_camt_test',
  {
    description:
      'Generate a valid camt.053 test bank statement from a SEPA pain.001 (credit transfer) or pain.008 (direct debit) file. Returns the camt.053 XML — ideal test data for reconciliation. 100% local.',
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
server.registerTool(
  'convert_mt940',
  {
    description:
      'Convert a legacy SWIFT MT940 bank statement (Customer Statement Message) to an ISO 20022 camt.053.001.02 XML statement. MT940 was retired by SWIFT in November 2025 and is being replaced by camt.053. Parses the balances and transactions, checks that opening balance + turnover = closing balance, and returns the camt.053 XML with the real balances and mixed debit/credit entries (RC/RD reversals handled). If the file contains several statements, only the first is converted. 100% local.',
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
      'Convert a BAI2 (Bank Administration Institute, version 2) cash-management bank statement — the dominant US/Canada statement format, the North-American counterpart of SWIFT MT940 — to an ISO 20022 camt.053.001.02 XML statement. Parses the 01/02/03/16/88 record hierarchy, infers debit/credit direction from the numeric type code (100–399 credit, 400–699 debit), scales integer minor-unit amounts by the currency, checks that opening ledger balance (010) + turnover = closing ledger balance (015), and returns the camt.053 XML with the real balances and mixed debit/credit entries. If the file contains several accounts, only the first is converted. 100% local.',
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

async function main() {
  await server.connect(new StdioServerTransport());
  console.error('[validatefin-mcp] ready'); // stderr OK ; jamais stdout
}

main().catch((err) => {
  console.error('[validatefin-mcp] fatal', err);
  process.exit(1);
});
