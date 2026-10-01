import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import {
  getAllRates,
  getRate,
  validateFormat,
  isEUMember,
  dataVersion,
} from 'eu-vat-rates-data'

const VERSION = '1.3.0'
const API_BASE = process.env.VATNODE_API_URL ?? 'https://api.vatnode.dev'
const API_KEY = process.env.VATNODE_API_KEY
const USER_AGENT = `vatnode-mcp/${VERSION} (+https://vatnode.dev)`

const server = new McpServer({ name: 'vatnode', version: VERSION })

const ok = (data: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  structuredContent: data as Record<string, unknown>,
})

const err = (message: string, hint?: string) => ({
  isError: true,
  content: [
    {
      type: 'text' as const,
      text: hint ? `${message}\n\nHint: ${hint}` : message,
    },
  ],
})

function normalizeVatId(vatId: string): string {
  return vatId.toUpperCase().replace(/[\s-]/g, '')
}

function buildRate(countryCode: string) {
  const r = getRate(countryCode)
  if (!r) return null
  return {
    countryCode,
    countryName: r.country,
    vatName: r.vat_name,
    vatAbbr: r.vat_abbr,
    currency: r.currency,
    standardRate: r.standard,
    reducedRates: [...r.reduced].sort((a, b) => b - a),
    superReducedRate: r.super_reduced,
    parkingRate: r.parking,
    vatNumberFormat: r.format ?? null,
    vatNumberPattern: r.pattern ?? null,
    identifiers: {
      registryAuthorityName: r.identifiers.registry_authority_name,
      registryName: r.identifiers.registry_name,
      registryCodeName: r.identifiers.registry_code_name,
      taxIdName: r.identifiers.tax_id_name,
      vatIdName: r.identifiers.vat_id_name,
    },
    updatedAt: dataVersion,
  }
}

// XI (Northern Ireland) is not formally in the EU but the VIES service treats
// it as an EU member for VAT purposes — include it alongside the 27 member states.
const isVIESEligible = (code: string) => isEUMember(code) || code === 'XI'

const EU_COUNTRY_CODES = Object.keys(getAllRates())
  .filter(isVIESEligible)
  .sort()

// ---------------------------------------------------------------------------
// Output schemas — declared so callers can type-check responses. `ok()` already
// returns structuredContent, which the SDK validates against these.
// ---------------------------------------------------------------------------

// Names, never numbers, keyed by ISO 639-1 language: every official language plus "en".
const localizedName = z.record(z.string()).nullable()

const rateShape = {
  countryCode: z.string(),
  countryName: z.string(),
  vatName: z.string().nullable(),
  vatAbbr: z.string().nullable(),
  currency: z.string().nullable(),
  standardRate: z.number().nullable(),
  reducedRates: z.array(z.number()),
  superReducedRate: z.number().nullable(),
  parkingRate: z.number().nullable(),
  vatNumberFormat: z.string().nullable(),
  vatNumberPattern: z.string().nullable(),
  identifiers: z.object({
    registryAuthorityName: localizedName,
    registryName: localizedName,
    registryCodeName: localizedName,
    taxIdName: localizedName,
    vatIdName: localizedName,
  }),
  updatedAt: z.string(),
}

// ---------------------------------------------------------------------------
// Free tools — no API key, no network (data bundled via eu-vat-rates-data)
// ---------------------------------------------------------------------------

server.registerTool(
  'list_eu_vat_rates',
  {
    title: 'List EU VAT rates',
    description:
      'Returns current VAT rates for all EU member states (plus XI for Northern Ireland). ' +
      'Read-only and offline: no network call, no API key, no rate limit, no side effects. Takes no arguments. ' +
      'Output: { rates: Array<{ countryCode, countryName, vatName, vatAbbr, currency, standardRate, reducedRates[], superReducedRate, parkingRate, vatNumberFormat, vatNumberPattern, identifiers, updatedAt }>, count, updatedAt }. Rates are percentages (e.g. 25.5). `identifiers` holds the names (not numbers) of the company registrar, the company register, the register number, the tax ID and the VAT ID, each keyed by language (every official language plus "en") or null. ' +
      'Use when the user asks for an overview, a comparison across countries, or "all EU VAT rates". ' +
      'For a single country prefer get_country_vat_rates. Data is sourced from the EU Commission TEDB and updated daily. Free, no API key required.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {},
    outputSchema: {
      rates: z.array(z.object(rateShape)),
      count: z.number(),
      updatedAt: z.string(),
    },
  },
  async () => {
    const rates = EU_COUNTRY_CODES.map((c) => buildRate(c)!).filter(Boolean)
    return ok({ rates, count: rates.length, updatedAt: dataVersion })
  },
)

server.registerTool(
  'get_country_vat_rates',
  {
    title: 'Get VAT rates for a country',
    description:
      'Returns the standard, reduced, super-reduced and parking VAT rates for a single European country, plus the VAT number format and regex. ' +
      'Read-only and offline: no network call, no API key, no rate limit, no side effects. ' +
      'Accepts ISO 3166-1 alpha-2 codes (DE, FR, IT, …); also covers non-EU European jurisdictions where available (NO, CH, GB, UA, TR, …). ' +
      'Output: { countryCode, countryName, vatName, vatAbbr, currency, standardRate, reducedRates[], superReducedRate, parkingRate, vatNumberFormat, vatNumberPattern, identifiers, updatedAt }; rates are percentages and may be null where not applicable. `identifiers` holds the names (not numbers) of the company registrar, the company register, the register number, the tax ID and the VAT ID, each keyed by language (every official language plus "en") or null, e.g. registryCodeName for FI is { fi: "Y-tunnus", sv: "FO-nummer", en: "Business ID" }. Returns an error if the country code is unknown. ' +
      'Use when the user asks "what is the VAT rate in X" or needs the VAT number format for a country. Free, no API key required.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      countryCode: z
        .string()
        .length(2)
        .describe('ISO 3166-1 alpha-2 country code, e.g. "DE", "FR", "IT".'),
    },
    outputSchema: rateShape,
  },
  async ({ countryCode }) => {
    const rate = buildRate(countryCode.toUpperCase())
    if (!rate) return err(`No VAT data for country code "${countryCode}".`)
    return ok(rate)
  },
)

server.registerTool(
  'check_vat_format',
  {
    title: 'Check VAT number format',
    description:
      'Performs an offline syntactic check of a VAT number against the country-specific regex pattern. ' +
      'Read-only and offline: no network call, no API key, no rate limit, no side effects. ' +
      'Does NOT verify the VAT with VIES (a valid format does not mean the VAT is real or active) — use validate_vat_number for that. ' +
      'Output: { input, normalized, countryCode, validFormat (boolean), error }; countryCode is null when the prefix is unknown. ' +
      'Use when the user wants a quick sanity check on the shape of a VAT ID without burning a quota call. Free, no API key required.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      vatId: z
        .string()
        .min(3)
        .describe(
          'A VAT number, with or without spaces/dashes, with or without country prefix (e.g. "DE123456789", "IE 6388047 V").',
        ),
    },
    outputSchema: {
      input: z.string(),
      normalized: z.string(),
      countryCode: z.string().nullable(),
      validFormat: z.boolean(),
      error: z.string().nullable(),
    },
  },
  async ({ vatId }) => {
    const normalized = normalizeVatId(vatId)
    const country = normalized.slice(0, 2)
    const valid = validateFormat(normalized)
    return ok({
      input: vatId,
      normalized,
      countryCode: getRate(country) ? country : null,
      validFormat: valid,
      error: valid ? null : `${normalized} does not match the expected VAT number format for ${country}.`,
    })
  },
)

server.registerTool(
  'list_supported_countries',
  {
    title: 'List supported countries',
    description:
      'Returns every country the vatnode server has VAT data for (EU-27 + XI for Northern Ireland + ~17 other European jurisdictions such as NO, CH, GB, UA, TR). ' +
      'Read-only and offline: no network call, no API key, no rate limit, no side effects. Takes no arguments. ' +
      'Output: { countries: Array<{ countryCode, countryName, isEUMember, viesValidationSupported }>, count, euCount, updatedAt }, sorted by countryCode. ' +
      '`viesValidationSupported: true` means validate_vat_number can do live VIES verification; non-EU jurisdictions are rate-lookup only. ' +
      'Use to discover coverage or to pick a valid countryCode before calling get_country_vat_rates or validate_vat_number.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {},
    outputSchema: {
      countries: z.array(
        z.object({
          countryCode: z.string(),
          countryName: z.string(),
          isEUMember: z.boolean(),
          viesValidationSupported: z.boolean(),
        }),
      ),
      count: z.number(),
      euCount: z.number(),
      updatedAt: z.string(),
    },
  },
  async () => {
    const all = getAllRates()
    const countries = Object.entries(all)
      .map(([code, r]) => ({
        countryCode: code,
        countryName: r.country,
        isEUMember: isVIESEligible(code),
        viesValidationSupported: isVIESEligible(code),
      }))
      .sort((a, b) => a.countryCode.localeCompare(b.countryCode))
    return ok({
      countries,
      count: countries.length,
      euCount: countries.filter((c) => c.isEUMember).length,
      updatedAt: dataVersion,
    })
  },
)

// ---------------------------------------------------------------------------
// Paid tools — require VATNODE_API_KEY
// ---------------------------------------------------------------------------

async function callVatnodeApi(path: string, init?: RequestInit) {
  if (!API_KEY) {
    return {
      ok: false as const,
      error: err(
        'This tool requires a vatnode API key.',
        'Set the VATNODE_API_KEY environment variable in your MCP client config. Get a free key at https://vatnode.dev/login?ref=mcp-tool (free tier includes a monthly request quota).',
      ),
    }
  }
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
      ...(init?.headers ?? {}),
    },
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    const code =
      (body as { error?: { code?: string } }).error?.code ?? `HTTP_${res.status}`
    const message =
      (body as { error?: { message?: string } }).error?.message ??
      `vatnode API returned ${res.status}`
    // A rejected key looks identical to a missing one from inside the client:
    // both end the call with nothing to act on. Say where the key comes from.
    const hint =
      res.status === 401
        ? 'Check that VATNODE_API_KEY in your MCP client config holds a real key from the vatnode dashboard (https://vatnode.dev/dashboard/api-keys) and not the placeholder from the setup example.'
        : undefined
    return { ok: false as const, error: err(`${code}: ${message}`, hint) }
  }
  return { ok: true as const, data: body }
}

server.registerTool(
  'validate_vat_number',
  {
    title: 'Validate EU VAT number',
    description:
      'Verifies an EU VAT number against the official VIES service and returns validity, company name, address, registration date and other metadata. ' +
      'The VIES consultation number (`consultationNumber`) is returned when a requester VAT is configured once in the vatnode dashboard (Account details) — a one-time account setup, not a per-call parameter. ' +
      'With a requester configured, every response is either a success with a non-null `consultationNumber` or an error; without one, `consultationNumber` is null and national-registry fallback stays enabled. ' +
      'Use whenever the user wants to confirm a VAT is real, look up the company behind a VAT, or needs evidence for accounting/compliance. ' +
      'Side effects: makes an authenticated network call to api.vatnode.dev (which queries the EU VIES service) and consumes one request from your monthly quota; it is read-only (verifies, never mutates) and safe to retry. ' +
      'Requires a vatnode API key (free tier available; set VATNODE_API_KEY). Only EU-27 + XI (Northern Ireland) are supported by VIES; other countries return an error.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      vatId: z
        .string()
        .min(3)
        .describe(
          'EU VAT number, with country prefix. Spaces and dashes are stripped. Examples: "DE123456789", "IE6388047V", "FR12345678901".',
        ),
    },
    // `.passthrough()` is load-bearing, not tidiness. This schema mirrors a
    // response shape owned by the API, and the API grows fields on its own
    // release schedule. A closed schema turns every such addition into a
    // protocol error on a *successful* check, because the client validates the
    // structured content it receives against what this declares.
    outputSchema: z
      .object({
        valid: z.boolean(),
        vatId: z.string(),
        countryCode: z.string(),
        countryName: z.string().nullable().optional(),
        companyName: z.string().nullable().optional(),
        companyAddress: z.string().nullable().optional(),
        companyRegistrationDate: z.string().nullable().optional(),
        companyForm: z.string().nullable().optional(),
        companyStatus: z.string().nullable().optional(),
        companyAgeYears: z.number().nullable().optional(),
        commercialName: z.string().nullable().optional(),
        industryDescription: z.string().nullable().optional(),
        secondaryActivities: z.array(z.string()).optional(),
        website: z.string().nullable().optional(),
        registryCode: z.string().nullable().optional(),
        registryCodeName: z.string().nullable().optional(),
        taxId: z.string().nullable().optional(),
        taxIdName: z.string().nullable().optional(),
        registryPrivacy: z.boolean().optional(),
        countryVat: z.object({}).passthrough().nullable().optional(),
        specialTerritory: z.object({}).passthrough().nullable().optional(),
        checkId: z.string().optional(),
        verifiedAt: z.string().optional(),
        consultationNumber: z.string().nullable().optional(),
        source: z.string().optional(),
      })
      .passthrough(),
  },
  async ({ vatId }) => {
    const normalized = normalizeVatId(vatId)
    const result = await callVatnodeApi(`/v1/vat/${encodeURIComponent(normalized)}`)
    if (!result.ok) return result.error
    return ok(result.data)
  },
)

// ---------------------------------------------------------------------------

const transport = new StdioServerTransport()
await server.connect(transport)
