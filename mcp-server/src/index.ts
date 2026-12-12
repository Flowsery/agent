#!/usr/bin/env bun

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z, type ZodRawShape, type ZodTypeAny } from "zod";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { RestClient } from "./rest-client.js";
import { withoutSchemaDialect } from "./schema-dialect.js";
import { isSetupPageRequest, sendSetupPage, type SetupPageConfig } from "./setup-page.js";
import {
  oauthConfigFromEnv,
  handleProtectedResourceMetadata,
  sendUnauthorized,
  looksLikeJwt,
  verifyOauthJwt,
} from "./oauth.js";

const SERVER_VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const isHttpMode = process.argv.includes("--http");
const HTTP_PORT = parseInt(process.env.PORT ?? "3100", 10);

const API_BASE_URL =
  process.env.FLOWSERY_API_URL ??
  "https://analytics.flowsery.com/analytics/api/v1";
const API_TOKEN = process.env.FLOWSERY_API_KEY ?? "";

if (!API_TOKEN && !isHttpMode) {
  console.error(
    "Error: FLOWSERY_API_KEY environment variable is required.\n" +
    "Create a workspace token at https://flowsery.com/api-tokens",
  );
  process.exit(1);
}

const api = new RestClient(API_BASE_URL, API_TOKEN);

const oauthConfig = oauthConfigFromEnv({
  resourceUrl: "https://mcp.flowsery.com/mcp",
  resourceName: "Flowsery",
});

const BreakdownDimension = z.enum([
  "device",
  "page",
  "entry_page",
  "exit_link",
  "hostname",
  "referrer",
  "channel",
  "campaign",
  "goal",
  "country",
  "region",
  "city",
  "browser",
  "browser_version",
  "os",
  "os_version",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "ref",
  "source",
  "via",
  "all_params",
]);

const TimeInterval = z.enum(["hour", "day", "week", "month"]);

const websiteSelectorFields = {
  websiteId: z
    .string()
    .optional()
    .describe(
      "Website ID from list_websites. Required with a workspace token unless domain is given; ignored with a website key.",
    ),
  domain: z
    .string()
    .optional()
    .describe(
      'Website domain from list_websites (e.g. "example.com"). Alternative to websiteId with a workspace token.',
    ),
};

const dateRangeFields = {
  startAt: z
    .string()
    .optional()
    .describe(
      'ISO 8601 start of the reporting window, date or datetime (e.g. "2026-01-01" or "2026-01-01T00:00:00Z"). Defaults to 30 days ago.',
    ),
  endAt: z
    .string()
    .optional()
    .describe(
      'ISO 8601 end of the reporting window (e.g. "2026-01-31"). Defaults to now.',
    ),
  timezone: z
    .string()
    .optional()
    .describe(
      'IANA timezone used to bound and bucket the window (e.g. "America/New_York"). Defaults to the website timezone from get_metadata.',
    ),
};

const paginationFields = {
  limit: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .optional()
    .describe(
      "Page size: how many of the top rows to return in this call. Omit for 100. Raise it for long-tail lists such as cities or pages.",
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "How many top rows to skip, for reading the next page. Omit to start at the first row. Keep paging while offset + limit is below pagination.total in the response.",
    ),
};

const filterFields = {
  filter_country: z
    .string()
    .optional()
    .describe(
      'Filter by country name as returned by get_countries (e.g. "United States"). Every filter_* value accepts the same operators: "v" is, "!v" is not, "~v" contains, "!~v" does not contain, "a|b" any of. Filters combine with AND.',
    ),
  filter_region: z
    .string()
    .optional()
    .describe('Filter by region name as returned by get_regions (e.g. "California")'),
  filter_city: z
    .string()
    .optional()
    .describe("Filter by city name as returned by get_cities"),
  filter_device: z
    .string()
    .optional()
    .describe(
      'Filter by device type as returned by get_devices: "Desktop", "Mobile" or "Tablet". Matching is case-sensitive.',
    ),
  filter_browser: z
    .string()
    .optional()
    .describe('Filter by browser name as returned by get_browsers (e.g. "Chrome")'),
  filter_os: z
    .string()
    .optional()
    .describe(
      'Filter by operating system name as returned by get_operating_systems (e.g. "iOS")',
    ),
  filter_referrer: z
    .string()
    .optional()
    .describe(
      'Filter by referrer as returned by get_referrers: a source name such as "Google" for recognized sites, otherwise the domain',
    ),
  filter_ref: z
    .string()
    .optional()
    .describe(
      'Keep only visitors whose first visit landed on a URL carrying this ?ref= tag, e.g. "producthunt" for example.com/?ref=producthunt. Values appear in get_breakdown with dimension ref.',
    ),
  filter_source: z
    .string()
    .optional()
    .describe(
      'Keep only visitors whose first visit landed on a URL carrying this ?source= tag, e.g. "twitter" for example.com/?source=twitter. Values appear in get_breakdown with dimension source.',
    ),
  filter_via: z
    .string()
    .optional()
    .describe(
      'Keep only sessions that landed on a URL carrying this ?via= tag, e.g. "jane" for example.com/?via=jane, the form many affiliate and referral programs use. Matched per session, not per visitor. Values appear in get_breakdown with dimension via.',
    ),
  filter_utm_source: z
    .string()
    .optional()
    .describe(
      'Keep only visitors whose first visit was tagged with this utm_source, the sender of the traffic, e.g. "newsletter" or "google". Values appear in get_breakdown with dimension utm_source.',
    ),
  filter_utm_medium: z
    .string()
    .optional()
    .describe(
      'Keep only visitors whose first visit was tagged with this utm_medium, the kind of marketing, e.g. "email", "cpc" or "social". Values appear in get_breakdown with dimension utm_medium.',
    ),
  filter_utm_campaign: z
    .string()
    .optional()
    .describe(
      'Keep only visitors whose first visit was tagged with this utm_campaign, the campaign name, e.g. "black_friday". Values appear in get_campaigns.',
    ),
  filter_utm_term: z
    .string()
    .optional()
    .describe(
      'Keep only visitors whose first visit was tagged with this utm_term, usually the paid search keyword, e.g. "web analytics". Values appear in get_breakdown with dimension utm_term.',
    ),
  filter_utm_content: z
    .string()
    .optional()
    .describe(
      'Keep only visitors whose first visit was tagged with this utm_content, which tells apart ads or links in one campaign, e.g. "header_cta". Values appear in get_breakdown with dimension utm_content.',
    ),
  filter_page: z
    .string()
    .optional()
    .describe(
      'Keep only sessions that viewed this page path at least once, e.g. "/pricing". Paths appear in get_pages.',
    ),
  filter_hostname: z
    .string()
    .optional()
    .describe(
      'Keep only sessions with at least one pageview on this hostname, e.g. "app.example.com" when one website tracks several domains or subdomains. Hostnames appear in get_hostnames.',
    ),
  filter_entry_page: z
    .string()
    .optional()
    .describe(
      'Keep only visitors whose first visit started on this page path, their landing page, e.g. "/blog/launch". Paths appear in get_breakdown with dimension entry_page.',
    ),
  filter_channel: z
    .string()
    .optional()
    .describe(
      'Keep only visitors whose first visit came from this marketing channel, e.g. "Organic Search" or "Paid Social". Channel names appear in get_channels.',
    ),
  filter_goal: z
    .string()
    .optional()
    .describe(
      'Keep only visitors who completed this goal in the window, e.g. "newsletter_signup". Goal names appear in get_goals.',
    ),
};

const unpagedQueryFields = {
  ...websiteSelectorFields,
  ...dateRangeFields,
  ...filterFields,
};

const queryFields = {
  ...unpagedQueryFields,
  ...paginationFields,
};

const workspaceIdField = {
  workspaceId: z
    .string()
    .optional()
    .describe(
      "Workspace to act in: an id from list_workspaces. Omit to use the default workspace. Use the same workspaceId for every call about the same workspace, since ids from one workspace do not exist in another",
    ),
};

const SERVER_INSTRUCTIONS =
  "A sign-in can reach several workspaces, each with its own data and role. Call list_workspaces when the user names a workspace, client or organization, or when data they expect is missing, then pass that id as workspaceId on every call about it. Without workspaceId, tools act in the default workspace. A 403 with code workspace_access_denied means the workspaceId is not one this sign-in can reach; pick an id from list_workspaces. A 403 with code permission_denied means this member's role lacks flowsery.write, which Admin and Editor hold: stop, do not retry, and tell the user a workspace admin has to change their role. A 403 with code subscription_required means the organization's current Flowsery plan does not include this; tell the user and stop, do not retry. A 401 with code token_issuer_lost_access means this connection lost access to the workspace; tell the user to reconnect Flowsery, or to have a workspace member create a new API key in Flowsery settings. A 401 with code oauth_account_not_found means the sign-in email has no Flowsery account; relay the message and ask the user to reconnect with the right email. A 429 means the rate limit was hit; wait for Retry-After and do not loop.";

const SERVER_DESCRIPTION =
  "Flowsery web analytics for the websites you track. Lets an agent answer traffic questions (visitors, sessions, bounce rate, revenue and conversion over any date range, trends by hour/day/week/month, top pages, referrers, channels, UTM campaigns, countries, devices, browsers and goals, all filterable), see who is on the site right now, look up one visitor's journey, and review the bugs and UX issues Flowsery's AI found in session recordings. It can also record or delete goal completions and change an issue's status.";

const SETUP_PAGE: SetupPageConfig = {
  key: "flowsery",
  title: "Flowsery",
  description: SERVER_DESCRIPTION,
  mcpUrl: "https://mcp.flowsery.com/mcp",
  websiteUrl: "https://flowsery.com/features/agents",
  repoUrl: "https://github.com/Flowsery/agent",
  iconUrl: "https://raw.githubusercontent.com/Flowsery/agent/main/assets/icon.svg",
  apiTokensUrl: "https://flowsery.com/api-tokens",
  apiKeyExample: "flow_ws_your_key",
};

const nullableString = z.string().nullable();
const optionalNumber = z.number().nullable().optional();

const resultSchema = (result: ZodTypeAny) => ({ result });

const envelope = <Data extends ZodTypeAny>(data: Data, extra: ZodRawShape = {}) =>
  resultSchema(
    z
      .object({
        status: z.string().describe('"success" on every successful call'),
        data,
        ...extra,
      })
      .passthrough(),
  );

const paginationSchema = z
  .object({
    limit: z.number(),
    offset: z.number(),
    total: z.number().describe("Rows matching the query before paging"),
  })
  .passthrough();

const breakdownRowSchema = z
  .object({
    value: nullableString.describe(
      'The dimension value, such as a page path, referrer or country name. "Unknown" when it was not captured',
    ),
    visitors: z.number(),
    revenue: optionalNumber,
    newRevenue: optionalNumber,
    renewalRevenue: optionalNumber,
    percentage: optionalNumber.describe("This row's share of visitors in the window, 0-100"),
    countryCode: nullableString.optional().describe("ISO 3166-1 alpha-2, on geographic rows"),
    iconUrl: nullableString.optional().describe("Favicon of the referring site, on referrer rows"),
  })
  .passthrough();

const breakdownOutput = envelope(z.array(breakdownRowSchema), {
  pagination: paginationSchema,
});

const websiteSchema = z
  .object({
    id: z.string().describe("Pass as websiteId to other tools"),
    domain: z.string(),
    timezone: z.string(),
    currency: z.string(),
    logo: nullableString.optional(),
    kpiColorScheme: nullableString.optional(),
    kpi: nullableString.optional().describe("Goal name used as the website's KPI"),
    trackingId: z.string().optional(),
    apiKeyPrefix: nullableString.optional(),
  })
  .passthrough();

const websiteMetadataSchema = z
  .object({
    domain: z.string(),
    timezone: z.string(),
    currency: z.string(),
    logo: nullableString.optional(),
    kpiColorScheme: nullableString.optional(),
    kpi: nullableString.optional(),
  })
  .passthrough();

const workspaceSchema = z
  .object({
    id: z.string().describe("Pass as workspaceId to other tools"),
    name: z.string(),
    organization: z.object({ id: z.string(), name: z.string() }).passthrough(),
    role: z.object({ key: z.string(), name: z.string() }).passthrough(),
    permissions: z.array(z.string()),
    isDefault: z.boolean(),
    current: z.boolean().describe("True for the workspace this call ran in"),
  })
  .passthrough();

const overviewSchema = z
  .object({
    visitors: optionalNumber,
    sessions: optionalNumber,
    bounceRate: optionalNumber.describe("Percentage, 0-100"),
    avgSessionDuration: optionalNumber.describe("Seconds"),
    avgEngagedTime: optionalNumber.describe("Seconds of active engagement"),
    revenue: optionalNumber,
    renewalRevenue: optionalNumber,
    refundedRevenue: optionalNumber,
    revenuePerVisitor: optionalNumber,
    conversionRate: optionalNumber.describe("Percentage, 0-100"),
    kpiValue: optionalNumber,
    kpiPerVisitor: optionalNumber,
    kpiConversionRate: optionalNumber,
    currency: nullableString.optional().describe("ISO 4217 code"),
  })
  .passthrough();

const timeseriesPointSchema = z
  .object({
    timestamp: nullableString.optional().describe("Bucket start, ISO 8601"),
    name: nullableString.optional().describe("Bucket label in the query timezone"),
    visitors: optionalNumber,
    sessions: optionalNumber,
    revenue: optionalNumber,
    newRevenue: optionalNumber,
    renewalRevenue: optionalNumber,
    refundedRevenue: optionalNumber,
    conversionRate: optionalNumber,
    kpiValue: optionalNumber,
  })
  .passthrough();

const issueSeverity = z.string().describe("low, medium, high or critical");
const issueStatus = z.string().describe("open, in_progress, resolved or suspended");

const issueFields = {
  id: z.string().describe("Pass as issueId to get_issue or update_issue_status"),
  websiteId: z.string(),
  title: z.string(),
  description: nullableString.optional(),
  severity: issueSeverity,
  status: issueStatus,
  sessionsCount: optionalNumber.describe("Analyzed sessions that hit this issue"),
  firstSeenAt: nullableString.optional(),
  lastSeenAt: nullableString.optional(),
  stepsToReplicate: z.array(z.string()).optional(),
  sampleRecordingId: nullableString.optional(),
  externalTicketProvider: nullableString.optional(),
  externalTicketKey: nullableString.optional(),
  externalTicketUrl: nullableString.optional(),
};

const issueSchema = z.object(issueFields).passthrough();

const issueDetailSchema = z
  .object({
    ...issueFields,
    occurrences: z
      .array(
        z
          .object({
            description: nullableString.optional(),
            atSeconds: optionalNumber,
            severity: issueSeverity.nullable().optional(),
          })
          .passthrough(),
      )
      .optional(),
    sessions: z
      .array(
        z
          .object({
            recordingId: nullableString.optional(),
            atSeconds: optionalNumber,
          })
          .passthrough(),
      )
      .optional(),
    comments: z
      .array(
        z
          .object({
            id: z.string().optional(),
            authorName: nullableString.optional(),
            body: nullableString.optional(),
            createdAt: nullableString.optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();

const mapVisitorSchema = z
  .object({
    visitorId: z.string().describe("Pass to get_visitor"),
    visitorUid: nullableString.optional(),
    country: nullableString.optional(),
    countryCode: nullableString.optional(),
    region: nullableString.optional(),
    city: nullableString.optional(),
    latitude: optionalNumber.describe("Rounded to 0.1 degrees"),
    longitude: optionalNumber.describe("Rounded to 0.1 degrees"),
    browser: nullableString.optional(),
    os: nullableString.optional(),
    deviceType: nullableString.optional(),
    currentUrl: nullableString.optional(),
    referrer: nullableString.optional(),
    referrerSource: nullableString.optional(),
    referrerIconUrl: nullableString.optional(),
    sessionStartTime: nullableString.optional(),
    pageviews: optionalNumber,
  })
  .passthrough();

const namedVersionSchema = z
  .object({ name: nullableString.optional(), version: nullableString.optional() })
  .passthrough();

const visitorProfileSchema = z
  .object({
    visitorId: z.string(),
    identity: z
      .object({
        country: nullableString.optional(),
        countryCode: nullableString.optional(),
        region: nullableString.optional(),
        city: nullableString.optional(),
        browser: namedVersionSchema.optional(),
        os: namedVersionSchema.optional(),
        device: z.object({ type: nullableString.optional() }).passthrough().optional(),
        viewport: z
          .object({ width: optionalNumber, height: optionalNumber })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
    source: nullableString.optional().describe("Acquisition source of the first session"),
    sourceIconUrl: nullableString.optional(),
    activity: z
      .object({
        visitCount: optionalNumber,
        pageViewCount: optionalNumber,
        firstVisitAt: nullableString.optional(),
        lastVisitAt: nullableString.optional(),
        currentUrl: nullableString.optional(),
        visitedPages: z
          .array(z.object({ url: nullableString.optional(), timestamp: nullableString.optional() }).passthrough())
          .optional(),
        completedCustomGoals: z
          .array(z.object({ name: nullableString.optional(), timestamp: nullableString.optional() }).passthrough())
          .optional(),
      })
      .passthrough()
      .optional(),
    revenue: z
      .object({
        totalRevenue: optionalNumber.describe("Net of refunds"),
        isCustomer: z.boolean().optional(),
        timeToFirstConversion: optionalNumber.describe("Seconds from first visit to first payment"),
      })
      .passthrough()
      .optional(),
    profile: z
      .object({ identified: z.literal(true) })
      .nullable()
      .optional()
      .describe("{ identified: true } for identified visitors, null for anonymous ones"),
    activityTimeline: z
      .array(
        z
          .object({
            type: z.string().describe("pageview, goal or payment"),
            timestamp: nullableString.optional(),
            url: nullableString.optional(),
            eventName: nullableString.optional().describe('Goal name, or "refund" on a refund entry'),
            amount: optionalNumber.describe("Payment amount; negative on a refund"),
          })
          .passthrough(),
      )
      .optional()
      .describe("Newest first"),
  })
  .passthrough();

const messageSchema = z.object({ message: z.string().optional() }).passthrough();

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const appendingWriteAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const destructiveAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

const destructiveAppendingAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

type RealtimeMapVisitor = Record<string, unknown>;
type RealtimeMapResponse = { data?: RealtimeMapVisitor[] } & Record<string, unknown>;

type VisitorProfileResponse = {
  data?: Record<string, unknown> & { profile?: Record<string, unknown> | null };
} & Record<string, unknown>;

const withoutVisitorIdentity = (response: VisitorProfileResponse) =>
  response.data
    ? {
        ...response,
        data: {
          ...response.data,
          profile: response.data.profile ? { identified: true } : null,
        },
      }
    : response;

const PERSONAL_MAP_FIELDS = ["name", "email", "userId", "totalRevenue", "isCustomer"];

const MAP_COORDINATE_DECIMALS = 1;

const roundCoordinate = (value: unknown) =>
  typeof value === "number" ? Number(value.toFixed(MAP_COORDINATE_DECIMALS)) : value;

const toMapVisitor = (visitor: RealtimeMapVisitor) => {
  const kept = Object.fromEntries(
    Object.entries(visitor).filter(([key]) => !PERSONAL_MAP_FIELDS.includes(key)),
  );
  return {
    ...kept,
    latitude: roundCoordinate(kept.latitude),
    longitude: roundCoordinate(kept.longitude),
  };
};

const LOCKED_ISSUE_ERROR = "Upgrade to view this issue";
const LOCKED_ISSUE_MESSAGE = "This issue is not included in the current Flowsery plan";

const toolResult = (data: unknown) => {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: { result: data },
  };
};

const toolError = (error: unknown) => {
  const raw = error instanceof Error ? error.message : String(error);
  const message = raw.replace(LOCKED_ISSUE_ERROR, LOCKED_ISSUE_MESSAGE);
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    isError: true,
  };
};

const cleanParams = (
  params: Record<string, unknown>,
): Record<string, unknown> => {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) {
      cleaned[key] = value;
    }
  }
  return cleaned;
};

const createMcpServer = (apiClient?: RestClient): McpServer => {
  const baseClient = apiClient ?? api;
  const server = new McpServer(
    {
      name: "flowsery",
      version: SERVER_VERSION,
      title: "Flowsery Analytics",
      description: SERVER_DESCRIPTION,
      websiteUrl: "https://flowsery.com/features/agents",
      icons: [
        {
          src: "https://raw.githubusercontent.com/Flowsery/agent/main/assets/icon.svg",
          mimeType: "image/svg+xml",
          sizes: ["any"],
        },
      ],
    },
    { instructions: SERVER_INSTRUCTIONS },
  );

  const tool = <Args extends ZodRawShape>(
    name: string,
    config: {
      title: string;
      description: string;
      inputSchema: Args;
      outputSchema: ZodRawShape;
      annotations: ToolAnnotations;
    },
    handler: (
      args: z.objectOutputType<Args, ZodTypeAny>,
      client: RestClient,
    ) => Promise<CallToolResult>,
  ) => {
    const inputSchema: ZodRawShape = { ...config.inputSchema, ...workspaceIdField };
    return server.registerTool(name, { ...config, inputSchema }, async (args) => {
      const { workspaceId, ...rest } = args as { workspaceId?: string };
      return handler(
        rest as z.objectOutputType<Args, ZodTypeAny>,
        baseClient.forWorkspace(workspaceId),
      );
    });
  };

  server.registerTool(
    "list_workspaces",
    {
      title: "List Workspaces",
      description:
        "List the workspaces this sign-in can act in, across every organization the user belongs to. Returns { status, data } with one entry per workspace: id, name, organization { id, name }, role { key, name }, permissions, isDefault and current. Call this when the user names a workspace, client or organization, or when data they expect is missing, then pass the matching id as workspaceId to every other tool. Without workspaceId, tools act in the workspace marked current. A workspace API token (flow_ws_) belongs to one workspace, so it lists only that one; a website key (flow_) belongs to one website and fails with a 400 here. Takes no arguments.",
      inputSchema: {},
      outputSchema: envelope(z.array(workspaceSchema)),
      annotations: readOnlyAnnotations,
    },
    async () => {
      try {
        const data = await baseClient.get("/workspaces");
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "list_websites",
    {
      title: "List Websites",
      description:
        "List the websites the current API token can read, with id, domain, timezone, currency, and KPI goal per site. A workspace token (flow_ws_) returns every website in the workspace; a website key (flow_) returns only its own. Call this first with a workspace token: every other tool then needs websiteId or domain from this list, and omitting both fails with 'Website ID or domain is required'. Takes no parameters. Use get_metadata instead when you already know the website and only need its settings.",
      inputSchema: {},
      outputSchema: envelope(z.array(websiteSchema)),
      annotations: readOnlyAnnotations,
    },
    async (_args, client) => {
      try {
        const data = await client.get("/websites");
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_metadata",
    {
      title: "Get Website Settings",
      description:
        "Get one website's settings: domain, timezone, currency, KPI goal name, logo, and color scheme. Read-only; nothing is changed. Call it after list_websites to learn the timezone and currency before running date-range reports, then pass that timezone to the report tools. With a workspace token pass websiteId or domain; with neither it returns the same website list as list_websites, so prefer list_websites for discovery. A website key needs no selector.",
      inputSchema: websiteSelectorFields,
      outputSchema: envelope(
        z
          .array(z.union([websiteSchema, websiteMetadataSchema]))
          .describe(
            "One entry with the website's settings, or the full website list when a workspace token passes no selector",
          ),
      ),
      annotations: readOnlyAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.get("/metadata", cleanParams(params));
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_overview",
    {
      title: "Get Traffic Overview",
      description:
        "Get headline totals for one website over a date range as a single row: visitors, sessions, bounce rate, average session duration, revenue, revenue per visitor, and conversion rate. Dates default to the last 30 days ending now; timezone defaults to the site setting. Every filter_* argument narrows the whole result, so filter_country plus filter_device answers 'mobile visitors from Germany' in one call. Use get_timeseries for the trend over time and a get_* breakdown tool for the split by page, source, or geography. Requires websiteId or domain with a workspace token.",
      inputSchema: unpagedQueryFields,
      outputSchema: envelope(
        z.array(overviewSchema).describe("Always exactly one row for the window"),
      ),
      annotations: readOnlyAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.get("/overview", cleanParams(params));
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_timeseries",
    {
      title: "Get Analytics Time Series",
      description:
        "Get the same metrics as get_overview bucketed by hour, day, week, or month, plus totals across the whole window. Returns one point per bucket with timestamp, name, visitors, sessions, revenue split into newRevenue, renewalRevenue and refundedRevenue, conversionRate, and kpiValue. Use this for trends and charts; use get_overview for one total and a get_* breakdown tool for a split by dimension rather than time. Dates default to the last 30 days and interval to day. Match interval to range: hourly buckets across a year return thousands of points. Requires websiteId or domain with a workspace token.",
      inputSchema: {
        ...unpagedQueryFields,
        interval: TimeInterval.optional().describe(
          "How much time each point covers. Omit for one point per day. Pick hour only for ranges of a few days.",
        ),
      },
      outputSchema: envelope(z.array(timeseriesPointSchema).describe("One point per time bucket"), {
        interval: z.string(),
        timezone: z.string(),
        currency: z.string(),
        totals: z
          .object({ visitors: optionalNumber, sessions: optionalNumber, revenue: optionalNumber })
          .passthrough()
          .describe("Totals across the whole window"),
        pagination: paginationSchema,
      }),
      annotations: readOnlyAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.get("/timeseries", cleanParams(params));
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_realtime",
    {
      title: "Get Active Visitor Count",
      description:
        "Count the visitors active on the site within the last 5 minutes. A point-in-time number with no history: it takes no date, filter, or pagination arguments. Use get_timeseries with interval hour for recent trends and get_realtime_map when you need where those visitors are. Returns data[0].visitors. Poll no more than once every 5 seconds. Requires websiteId or domain with a workspace token.",
      inputSchema: websiteSelectorFields,
      outputSchema: envelope(
        z
          .array(z.object({ visitors: z.number() }).passthrough())
          .describe("One row; visitors is the count active in the last 5 minutes"),
      ),
      annotations: readOnlyAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.get("/realtime", cleanParams(params));
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_realtime_map",
    {
      title: "Get Live Visitor Map",
      description:
        "Get the visitors active on the user's own website in the last 5 minutes with their approximate city-level location, for a live map view. Coordinates are rounded to 0.1 degrees, and no IP addresses or other identifying details are returned. Use get_realtime when only the count matters, and get_countries or get_cities for geography over a historical date range. Takes only the website selector: no dates, filters, or pagination. Poll no more than once every 5 seconds. Requires websiteId or domain with a workspace token.",
      inputSchema: websiteSelectorFields,
      outputSchema: envelope(
        z
          .array(mapVisitorSchema)
          .describe("Up to 1000 active visitors. Names, emails and per-visitor revenue are left out"),
      ),
      annotations: readOnlyAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.get<RealtimeMapResponse>(
          "/realtime/map",
          cleanParams(params),
        );
        return toolResult({
          ...data,
          data: (data.data ?? []).map(toMapVisitor),
        });
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_pages",
    {
      title: "Get Top Pages",
      description:
        "Get page paths ranked by visitors, descending, for a date range: which pages get the most traffic. Use get_breakdown with dimension entry_page for landing pages or exit_link for outbound clicks, and get_hostnames when the site serves several domains. Add filter_utm_campaign or filter_referrer to see where one source's traffic landed. Rows carry value, visitors, revenue, and percentage with pagination.total. Dates default to the last 30 days; all filter_* arguments apply. Requires websiteId or domain with a workspace token.",
      inputSchema: queryFields,
      outputSchema: breakdownOutput,
      annotations: readOnlyAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.get("/pages", cleanParams(params));
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_referrers",
    {
      title: "Get Top Referrers",
      description:
        "Get referrers ranked by visitors, descending: which external sites sent traffic in the date range. Recognized sites appear under a source name (Google, ChatGPT, Reddit), others under their domain. Use get_channels when you want traffic grouped into GA4-style channels (Direct, Organic Search, Paid Social) instead of individual domains, and get_campaigns or get_breakdown with dimension utm_source for traffic identified by UTM tags rather than referrer. Rows carry value, visitors, revenue, and percentage with pagination.total. Dates default to the last 30 days; all filter_* arguments apply. Requires websiteId or domain with a workspace token.",
      inputSchema: queryFields,
      outputSchema: breakdownOutput,
      annotations: readOnlyAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.get("/referrers", cleanParams(params));
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_countries",
    {
      title: "Get Visitors by Country",
      description: "Get visitors grouped by country, ranked by visitors descending, for a date range. Coarsest of the three geographic tools: use get_regions for states or provinces and get_cities for cities, and add filter_country to either to drill into one country. Use get_realtime_map for where visitors are right now instead of over a range. Rows carry value, visitors, revenue, and percentage with pagination.total. Dates default to the last 30 days; all filter_* arguments apply. Requires websiteId or domain with a workspace token.",
      inputSchema: queryFields,
      outputSchema: breakdownOutput,
      annotations: readOnlyAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.get("/countries", cleanParams(params));
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_regions",
    {
      title: "Get Visitors by Region",
      description: "Get visitors grouped by region or state name (such as California or Bavaria), ranked by visitors descending, for a date range. Sits between get_countries (coarser) and get_cities (finer); combine with filter_country to list the regions of one country. Pass filter_region to other tools to scope them to one region. Rows carry value, visitors, revenue, and percentage with pagination.total. Dates default to the last 30 days; all filter_* arguments apply. Requires websiteId or domain with a workspace token.",
      inputSchema: queryFields,
      outputSchema: breakdownOutput,
      annotations: readOnlyAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.get("/regions", cleanParams(params));
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_cities",
    {
      title: "Get Visitors by City",
      description: "Get visitors grouped by city, ranked by visitors descending, for a date range. Finest geographic tool and the longest tail: pass filter_country or filter_region first so the top rows are meaningful, and raise limit when you need more rows. Use get_countries or get_regions for a coarser view. Rows carry value, visitors, revenue, and percentage with pagination.total. Dates default to the last 30 days; all filter_* arguments apply. Requires websiteId or domain with a workspace token.",
      inputSchema: queryFields,
      outputSchema: breakdownOutput,
      annotations: readOnlyAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.get("/cities", cleanParams(params));
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_devices",
    {
      title: "Get Visitors by Device",
      description:
        "Get visitors split by device type (Desktop, Mobile, Tablet), ranked by visitors descending, for a date range. Use this for the mobile-versus-desktop question; use get_browsers or get_operating_systems for the software split. Pass filter_device to any other tool to restrict it to one device type instead. Three rows at most, so pagination rarely matters. Rows carry value, visitors, revenue, and percentage. Dates default to the last 30 days; all filter_* arguments apply. Requires websiteId or domain with a workspace token.",
      inputSchema: queryFields,
      outputSchema: breakdownOutput,
      annotations: readOnlyAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.get("/devices", cleanParams(params));
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_browsers",
    {
      title: "Get Visitors by Browser",
      description:
        "Get visitors grouped by browser name (Chrome, Safari, Firefox, Edge, and others), ranked by visitors descending, for a date range. Names only: use get_breakdown with dimension browser_version for versions, get_operating_systems for the OS split, and get_devices for desktop versus mobile. Pass filter_browser to other tools to scope them to one browser. Rows carry value, visitors, revenue, and percentage with pagination.total. Dates default to the last 30 days; all filter_* arguments apply. Requires websiteId or domain with a workspace token.",
      inputSchema: queryFields,
      outputSchema: breakdownOutput,
      annotations: readOnlyAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.get("/browsers", cleanParams(params));
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_operating_systems",
    {
      title: "Get Visitors by Operating System",
      description:
        "Get visitors grouped by operating system (Mac OS, Windows, iOS, Android, Linux, and others), ranked by visitors descending, for a date range. Names only: use get_breakdown with dimension os_version for versions, get_browsers for the browser split, and get_devices for desktop versus mobile. Pass filter_os to other tools to scope them to one OS. Rows carry value, visitors, revenue, and percentage with pagination.total. Dates default to the last 30 days; all filter_* arguments apply. Requires websiteId or domain with a workspace token.",
      inputSchema: queryFields,
      outputSchema: breakdownOutput,
      annotations: readOnlyAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.get(
          "/operating-systems",
          cleanParams(params),
        );
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_campaigns",
    {
      title: "Get Campaign Performance",
      description:
        "Get UTM campaigns (utm_campaign values) ranked by visitors descending for a date range. Only visits tagged with utm_campaign appear, so untagged traffic is absent; use get_referrers or get_channels for the full source picture. Use get_breakdown with dimension utm_source, utm_medium, utm_term, utm_content, or all_params for the other tracking parameters. Rows carry value, visitors, revenue, and percentage with pagination.total. Dates default to the last 30 days; all filter_* arguments apply. Requires websiteId or domain with a workspace token.",
      inputSchema: queryFields,
      outputSchema: breakdownOutput,
      annotations: readOnlyAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.get("/campaigns", cleanParams(params));
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_hostnames",
    {
      title: "Get Visitors by Hostname",
      description: "Get visitors grouped by hostname, ranked by visitors descending, for a date range. Useful when one website tracks several domains or subdomains (www, app, docs); a single-domain site returns one row. Use get_pages for paths within a host, and pass filter_hostname to any other tool to scope it to one host. Rows carry value, visitors, revenue, and percentage with pagination.total. Dates default to the last 30 days; all filter_* arguments apply. Requires websiteId or domain with a workspace token.",
      inputSchema: queryFields,
      outputSchema: breakdownOutput,
      annotations: readOnlyAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.get("/hostnames", cleanParams(params));
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_channels",
    {
      title: "Get Traffic by Channel",
      description:
        "Get visitors grouped into GA4-aligned marketing channels (Organic Search, Paid Search, Organic Social, Paid Social, Email, Display, Referral, Direct, Affiliate, Video, SMS, Audio), ranked by visitors descending, for a date range. Channels are classified from the referrer domain and utm_medium or utm_source. Use this first for the traffic mix, then get_referrers for the domains behind Referral and Organic Social, or get_campaigns for tagged campaigns. Rows carry value, visitors, revenue, and percentage with pagination.total. Dates default to the last 30 days; all filter_* arguments apply. Requires websiteId or domain with a workspace token.",
      inputSchema: queryFields,
      outputSchema: breakdownOutput,
      annotations: readOnlyAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.get("/channels", cleanParams(params));
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_goals",
    {
      title: "Get Goal Completions",
      description:
        "Get every configured goal (custom events plus the auto-created payment and free_trial goals) with how many visitors completed it in the date range. Use this to compare conversions across goals; use get_overview for conversion_rate against the site's KPI goal, get_breakdown with dimension goal for the same list with revenue and percentage, and get_visitor for one person's completions. Dates default to the last 30 days; filter_* narrows the visitors counted and limit/offset page the goal list. Goals are created by track_goal. Requires websiteId or domain with a workspace token.",
      inputSchema: queryFields,
      outputSchema: envelope(
        z.array(
          z
            .object({
              id: z.string().optional(),
              name: z.string().describe("Goal name; pass as filter_goal or to delete_goals"),
              completions: optionalNumber.describe("Completions in the window"),
              visitors: optionalNumber.describe("Same as completions"),
            })
            .passthrough(),
        ),
        { pagination: paginationSchema },
      ),
      annotations: readOnlyAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.get("/goals", cleanParams(params));
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_breakdown",
    {
      title: "Get Breakdown by Dimension",
      description:
        "Group visitors by any one of 25 dimensions, ranked by visitors descending, for a date range. Generic form of the named get_* breakdown tools: use it for dimensions without one (entry_page, exit_link, browser_version, os_version, utm_source, utm_medium, utm_term, utm_content, ref, source, via, all_params); for page, referrer, country, region, city, device, browser, os, campaign, hostname, channel, or goal the dedicated tool returns the same rows. Combine dimension with filter_* to drill in: dimension page plus filter_utm_campaign shows where one campaign landed. Rows carry value, visitors, revenue, and percentage with pagination.total. Dates default to the last 30 days; all filter_* arguments apply. Requires websiteId or domain with a workspace token.",
      inputSchema: {
        ...queryFields,
        dimension: BreakdownDimension.describe(
          "Dimension to group by. Without a dedicated tool: entry_page (landing page), exit_link (outbound click), browser_version, os_version, utm_source, utm_medium, utm_term, utm_content, ref, source, via, all_params (every tracking parameter at once). With one: device, page, hostname, referrer, channel, campaign (same as utm_campaign), goal, country, region, city, browser, os.",
        ),
      },
      outputSchema: breakdownOutput,
      annotations: readOnlyAnnotations,
    },
    async ({ dimension, ...params }, client) => {
      try {
        const data = await client.get(
          "/breakdown",
          cleanParams({ dimension, ...params }),
        );
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_visitor",
    {
      title: "Get Visitor Profile",
      description:
        "Get the analytics for one visitor to the user's own website: country and city, device and browser, acquisition source, activity (visit and pageview counts, visited pages, completed goals), revenue totals, whether the visitor is identified, and a timeline of pageviews, goals, and purchase amounts, newest first. Names, emails, user IDs, IP addresses, and card or billing details are never returned. Call it only when the user asks about a specific visitor, and share only what answers the question. profile is null for anonymous visitors; each list is capped at the 100 most recent items. Use the aggregate get_* tools for questions about many visitors. visitorId is the visitor record ID from get_realtime_map or the dashboard visitor view, not the _fs_vid cookie value; an unknown id, or one from another website, fails with 'Visitor not found'. Requires websiteId or domain with a workspace token.",
      inputSchema: {
        ...websiteSelectorFields,
        visitorId: z
          .string()
          .describe(
            "Visitor record ID from get_realtime_map or the dashboard visitor view (not the _fs_vid cookie value)",
          ),
      },
      outputSchema: envelope(visitorProfileSchema),
      annotations: readOnlyAnnotations,
    },
    async ({ visitorId, ...params }, client) => {
      try {
        const data = await client.get<VisitorProfileResponse>(
          `/visitors/${visitorId}`,
          cleanParams(params),
        );
        return toolResult(withoutVisitorIdentity(data));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "list_issues",
    {
      title: "List Detected Issues",
      description:
        "List issues the AI found while analyzing session recordings: bugs, broken flows, and UX problems, deduplicated across sessions and ranked by severity (or by last seen with sort recency). Each row has title, severity, status, sessions affected, and first/last seen; the response also carries site-wide open, in_progress, and resolved counts plus pagination.total. Start here for 'what is broken', then call get_issue with an id for occurrences, steps to replicate, and comments. Suspended issues are hidden unless status is suspended, so an issue that vanished was probably suspended, not deleted. On a free trial only the first 10 issues are listed and counted. Requires websiteId or domain with a workspace token.",
      inputSchema: {
        ...websiteSelectorFields,
        status: z
          .enum(["open", "in_progress", "resolved", "suspended"])
          .optional()
          .describe(
            "Only list issues in this workflow state: open is new and untriaged, in_progress is being worked on, resolved was marked fixed, suspended was hidden as a known non-problem. Omit to list open, in_progress and resolved together; suspended issues appear only with status suspended.",
          ),
        severity: z
          .enum(["low", "medium", "high", "critical"])
          .optional()
          .describe(
            "Only list issues at this severity, as rated by the AI that found them. Omit to include every severity.",
          ),
        search: z
          .string()
          .optional()
          .describe("Words to look for in issue titles and descriptions, e.g. \"checkout\""),
        sort: z
          .enum(["severity", "recency"])
          .optional()
          .describe(
            "severity puts the most severe issues first; recency puts the most recently seen first. Omit to sort by severity.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .optional()
          .describe("Page size: how many issues to return in this call. Omit for 100."),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            "How many issues to skip, for reading the next page. Omit to start at the first one.",
          ),
      },
      outputSchema: envelope(z.array(issueSchema), {
        counts: z
          .object({ open: optionalNumber, inProgress: optionalNumber, resolved: optionalNumber })
          .passthrough()
          .describe("Issue counts by status for the whole website, ignoring filters"),
        pagination: paginationSchema,
      }),
      annotations: readOnlyAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.get("/issues", cleanParams(params));
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "get_issue",
    {
      title: "Get Issue Detail",
      description:
        "Get full detail for one AI-detected issue: every occurrence with timestamps, the sessions behind it, steps to replicate, comments, and any linked Linear or Jira ticket. Get issueId from list_issues; use this only when you need the evidence behind one issue. An unknown id, or one from another website, fails with 'Issue not found'; on a free trial only the first 10 issues are available, and later ones fail as not included in the current plan. Each session lists its recording id, the anonymous visitorUid, start URL and page title, timing and event counts; no names, emails or locations are returned, so surface only what answers the question. Requires websiteId or domain with a workspace token.",
      inputSchema: {
        ...websiteSelectorFields,
        issueId: z.string().describe("Issue ID from list_issues"),
      },
      outputSchema: envelope(issueDetailSchema),
      annotations: readOnlyAnnotations,
    },
    async ({ issueId, ...params }, client) => {
      try {
        const data = await client.get(
          `/issues/${issueId}`,
          cleanParams(params),
        );
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "update_issue_status",
    {
      title: "Update Issue Status",
      description:
        "Set an issue's status to open, in_progress, resolved, or suspended and return the updated issue. Only the status changes; title, severity, occurrences, and comments stay, and any status can be set again later, so this is reversible. Confirm which state the user means before calling: resolved asserts the bug is fixed, suspended hides a known non-problem from the default list_issues result. Not a delete: issues cannot be removed through this server. Get issueId from list_issues; an unknown id fails with 'Issue not found', and on a free trial issues beyond the first 10 fail as not included in the current plan. Requires websiteId or domain with a workspace token.",
      inputSchema: {
        ...websiteSelectorFields,
        issueId: z.string().describe("Issue ID from list_issues"),
        status: z
          .enum(["open", "in_progress", "resolved", "suspended"])
          .describe(
            "New status. resolved asserts the bug is fixed; suspended hides a known non-problem from default listings; open and in_progress keep it visible",
          ),
      },
      outputSchema: envelope(issueDetailSchema.describe("The full issue after the change")),
      annotations: destructiveAnnotations,
    },
    async ({ issueId, status, ...params }, client) => {
      try {
        const data = await client.patch(
          `/issues/${issueId}`,
          { status },
          cleanParams(params),
        );
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "track_goal",
    {
      title: "Track Goal Event",
      description:
        "Record one completion of a custom goal. The goal is created on first use, so no setup call is needed. Pass visitorUid (the anonymous visitor ID Flowsery assigned on the user's own website) so the completion attaches to that visitor's sessions and source; omit it for an anonymous completion. Each call appends a completion, so repeating it counts the goal twice. Use track_payment for revenue, which records a payment goal on its own. Undo with delete_goals. Requires websiteId or domain with a workspace token.",
      inputSchema: {
        ...websiteSelectorFields,
        name: z
          .string()
          .min(1)
          .max(64)
          .regex(
            /^[a-z0-9_-]+$/,
            "Goal names may contain only lowercase letters, digits, underscores and hyphens",
          )
          .describe(
            'Which goal was completed, e.g. "newsletter_signup" or "add-to-cart". Reuse the exact name for repeat completions: get_goals, filter_goal and delete_goals all match on it.',
          ),
        visitorUid: z
          .string()
          .optional()
          .describe(
            "Anonymous visitor ID Flowsery assigned on the user's own website (the _fs_vid value). Omit to record an anonymous completion.",
          ),
        sessionUid: z
          .string()
          .optional()
          .describe(
            "Session ID of the visitor's current session (the _fs_sid value). Ties the completion to that session; without it a server-side call uses the visitor's latest active session.",
          ),
        timezone: z
          .string()
          .optional()
          .describe(
            'The visitor\'s IANA timezone (e.g. "Europe/Berlin"). Helps place the visitor in a country when the call comes from a server or proxy.',
          ),
        metadata: z
          .record(z.string())
          .optional()
          .describe(
            'Extra context saved with this completion, such as { "plan": "pro", "source": "footer" }. At most 10 keys; omit when there is nothing to add.',
          ),
      },
      outputSchema: envelope(
        z
          .array(messageSchema)
          .describe(
            "One confirmation message. The completion is written asynchronously and shows in get_goals shortly after",
          ),
      ),
      annotations: appendingWriteAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.post("/goals", params);
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  tool(
    "delete_goals",
    {
      title: "Delete Goal Events",
      description:
        "Permanently delete recorded goal completions matching every filter given (filters combine with AND). At least one of visitorId, name, startAt, or endAt is required or the call fails before reaching the API; startAt and endAt are independent, so one bound alone is allowed. Without a date range, matches are deleted across the whole history. Returns the number of rows deleted. Cannot be undone: restate website, filters, and range and get explicit confirmation first. Deletes completions only; the goal definition stays and get_goals still lists it. Use delete_payments for revenue records and update_issue_status for issues. Requires websiteId or domain with a workspace token.",
      inputSchema: {
        ...websiteSelectorFields,
        visitorId: z
          .string()
          .optional()
          .describe(
            "Delete completions of this visitor (the id get_visitor takes). Combined with the other filters using AND.",
          ),
        name: z
          .string()
          .optional()
          .describe("Delete completions of this goal name (as listed by get_goals)"),
        startAt: z
          .string()
          .optional()
          .describe(
            'ISO 8601 start of the deletion window, inclusive (e.g. "2026-01-01T00:00:00Z"). May be used without endAt.',
          ),
        endAt: z
          .string()
          .optional()
          .describe(
            'ISO 8601 end of the deletion window, inclusive (e.g. "2026-01-31T23:59:59Z"). May be used without startAt.',
          ),
      },
      outputSchema: envelope(
        z.array(
          z
            .object({
              deleted: z.number().describe("Completions removed"),
              message: z.string().optional(),
            })
            .passthrough(),
        ),
      ),
      annotations: destructiveAnnotations,
    },
    async (params, client) => {
      try {
        const cleaned = cleanParams(params);
        const hasDeleteFilter = ["visitorId", "name", "startAt", "endAt"].some(
          (key) => cleaned[key] !== undefined,
        );
        if (!hasDeleteFilter) {
          throw new Error(
            "At least one filter required: visitorId, name, startAt, or endAt",
          );
        }
        const data = await client.delete("/goals", cleaned);
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );
  tool(
    "track_payment",
    {
      title: "Track Payment",
      description:
        "Record an analytics payment; this never charges a customer, moves money, or issues a refund. Revenue appears in get_overview, get_timeseries, every breakdown's revenue column, and the visitor profile. Skip it when the site's provider (Stripe, LemonSqueezy, Polar, and other connected providers) is tracked automatically, or the revenue is counted twice; use track_goal for conversions without revenue. transactionId must be unique: a repeated id is rejected, not deduplicated. A new payment also records a payment goal completion (free_trial when amount is 0); isRenewal skips that. isRefund with an existing transactionId overwrites that payment's recorded refund amount and any supplied customer attribution instead of adding a row. Attribution looks up a known visitor by visitorUid, customerId, or email; with no match the revenue is kept but its source shows as Unknown. Send email and name only when the user supplied them and wants the payment attributed. Undo with delete_payments. Requires websiteId or domain with a workspace token.",
      inputSchema: {
        ...websiteSelectorFields,
        amount: z
          .number()
          .describe(
            "Payment amount in major currency units (e.g. 29.99). With isRefund, the amount refunded. 0 records a free_trial goal instead of a payment goal.",
          ),
        currency: z.string().describe('Currency code (e.g. "USD", "EUR")'),
        transactionId: z
          .string()
          .describe(
            "Unique transaction ID from the payment provider. Must not repeat across payments; reuse it only with isRefund to mark that payment refunded.",
          ),
        visitorUid: z
          .string()
          .optional()
          .describe(
            "Anonymous visitor ID Flowsery assigned on the user's own website (the _fs_vid value). Without it, or a customerId or email matching a known visitor, the payment is attributed to Unknown.",
          ),
        sessionUid: z
          .string()
          .optional()
          .describe(
            "Session ID of the visitor's current session (the _fs_sid value), so the payment is tied to that session",
          ),
        timezone: z
          .string()
          .optional()
          .describe(
            'The visitor\'s IANA timezone (e.g. "Europe/Berlin"). Helps place the visitor in a country when the call comes from a server or proxy.',
          ),
        email: z
          .string()
          .optional()
          .describe("Customer email, used only to attribute the payment to a known visitor"),
        name: z.string().optional().describe("Customer name shown on the payment"),
        customerId: z
          .string()
          .optional()
          .describe(
            "Customer ID from the payment provider. Also used to find the visitor when visitorUid is absent.",
          ),
        isRenewal: z
          .boolean()
          .optional()
          .describe(
            "True for recurring or renewal charges. Renewals count in revenue but do not record the automatic payment goal.",
          ),
        isRefund: z
          .boolean()
          .optional()
          .describe(
            "True to record a refund that already happened. With an existing transactionId, marks that payment refunded by amount instead of creating a new record.",
          ),
        timestamp: z
          .string()
          .optional()
          .describe(
            'ISO 8601 time the payment happened (e.g. "2026-01-15T10:30:00Z"), for backfilling. Defaults to now.',
          ),
        customerIp: z
          .string()
          .optional()
          .describe(
            "The buyer's IP address at checkout, for a server-side call that cannot match the payment to a visitor. Flowsery keeps only the country it resolves from it.",
          ),
        customerUserAgent: z
          .string()
          .max(1024)
          .optional()
          .describe(
            "The buyer's User-Agent at checkout, for the same case. Flowsery keeps the browser, OS and device it resolves from it.",
          ),
      },
      outputSchema: envelope(
        z
          .array(messageSchema)
          .describe("One confirmation message once the payment is stored"),
      ),
      annotations: destructiveAppendingAnnotations,
    },
    async (params, client) => {
      try {
        const data = await client.post("/payments", params);
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );
  tool(
    "delete_payments",
    {
      title: "Delete Payments",
      description:
        "Permanently delete analytics payment records, without issuing refunds or changing a payment provider. Deletes records matching every filter given (filters combine with AND): one transactionId, all payments of a visitorId, and/or a creation window. At least one of transactionId, visitorId, startAt, or endAt is required or the call fails before reaching the API; startAt and endAt are independent, so one bound alone is allowed. Without a date range, matches are deleted across the whole history. Returns the number of rows deleted. Cannot be undone and removes the revenue from every report and visitor profile, so restate website, filters, and range and get explicit confirmation first. To record a refund that already happened, use track_payment with isRefund instead. Requires websiteId or domain with a workspace token.",
      inputSchema: {
        ...websiteSelectorFields,
        transactionId: z
          .string()
          .optional()
          .describe(
            "Delete the single payment with this transaction ID. Combined with the other filters using AND.",
          ),
        visitorId: z
          .string()
          .optional()
          .describe("Delete all payments of this visitor (the id get_visitor takes)"),
        startAt: z
          .string()
          .optional()
          .describe(
            'ISO 8601 start of the deletion window, inclusive (e.g. "2026-01-01T00:00:00Z"). May be used without endAt.',
          ),
        endAt: z
          .string()
          .optional()
          .describe(
            'ISO 8601 end of the deletion window, inclusive (e.g. "2026-01-31T23:59:59Z"). May be used without startAt.',
          ),
      },
      outputSchema: envelope(
        z.array(
          z
            .object({
              deleted: z.number().describe("Payment records removed"),
              message: z.string().optional(),
            })
            .passthrough(),
        ),
      ),
      annotations: destructiveAnnotations,
    },
    async (params, client) => {
      try {
        const cleaned = cleanParams(params);
        const hasDeleteFilter = [
          "transactionId",
          "visitorId",
          "startAt",
          "endAt",
        ].some((key) => cleaned[key] !== undefined);
        if (!hasDeleteFilter) {
          throw new Error(
            "At least one filter required: transactionId, visitorId, startAt, or endAt",
          );
        }
        const data = await client.delete("/payments", cleaned);
        return toolResult(data);
      } catch (error) {
        return toolError(error);
      }
    },
  );

  return server;
};

const SSE_ACCEPT = 'application/json, text/event-stream';

// The MCP SDK 406s unless Accept lists both types. `@hono/node-server` v1 rebuilds the
// request from rawHeaders, so headers.accept alone is not enough.
const MAX_BODY_BYTES = 4 * 1024 * 1024;

type JsonRpcRequest = { id?: string | number | null; method?: string };

const readJsonBody = (req: IncomingMessage): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : undefined);
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });

const sendJsonRpcError = (
  res: ServerResponse,
  status: number,
  id: JsonRpcRequest["id"],
  code: number,
  message: string,
) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }));
};

const sendMethodNotAllowed = (res: ServerResponse) => {
  res.writeHead(405, { "Content-Type": "application/json", Allow: "POST" });
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message: "Method not allowed. This server is stateless and takes POST only." },
    }),
  );
};

const isDiscoverRequest = (body: unknown): body is JsonRpcRequest =>
  !!body && typeof body === "object" && (body as JsonRpcRequest).method === "server/discover";

const forceStreamableAccept = (req: IncomingMessage) => {
  req.headers.accept = SSE_ACCEPT;

  const raw = req.rawHeaders;
  const index = raw.findIndex((entry, i) => i % 2 === 0 && entry.toLowerCase() === 'accept');

  if (index === -1) raw.push('Accept', SSE_ACCEPT);
  else raw[index + 1] = SSE_ACCEPT;
};

const main = async (): Promise<void> => {
  if (isHttpMode) {
    const httpServer = createServer(async (req, res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Expose-Headers", "mcp-session-id");

      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
          "Access-Control-Allow-Headers":
            "Content-Type, Authorization, mcp-session-id",
        });
        res.end();
        return;
      }

      if (req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }

      if (req.url === "/.well-known/glama.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            $schema: "https://glama.ai/mcp/schemas/connector.json",
            maintainers: [{ email: "taras.shinkarenko@gmail.com" }],
          })
        );
        return;
      }

      if (req.url === "/.well-known/openai-apps-challenge") {
        const challenge = process.env.OPENAI_APPS_CHALLENGE;
        if (challenge) {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end(challenge);
        } else {
          res.writeHead(404);
          res.end("Not found");
        }
        return;
      }

      if (handleProtectedResourceMetadata(oauthConfig, req, res)) {
        return;
      }

      if (req.url === "/mcp") {
        if (isSetupPageRequest(req)) {
          sendSetupPage(SETUP_PAGE, req, res);
          return;
        }

        // Extract Bearer token from the incoming request
        const authHeader = req.headers.authorization ?? "";
        const bearerToken = authHeader.startsWith("Bearer ")
          ? authHeader.slice(7)
          : authHeader;

        if (!bearerToken && oauthConfig.oauthRequired) {
          sendUnauthorized(oauthConfig, res, "Authentication required");
          return;
        }

        if (bearerToken && looksLikeJwt(bearerToken)) {
          const verdict = await verifyOauthJwt(oauthConfig, bearerToken);
          if (!verdict.valid) {
            sendUnauthorized(oauthConfig, res, verdict.error);
            return;
          }
        }

        if (req.method !== "POST") {
          sendMethodNotAllowed(res);
          return;
        }

        const token = bearerToken || API_TOKEN;
        const reqApi = new RestClient(API_BASE_URL, token);

        const wantsSse = (req.headers.accept ?? '').includes('text/event-stream');
        if (!wantsSse) forceStreamableAccept(req);

        // Stateless mode requires a fresh transport per request
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: !wantsSse,
        });
        const reqServer = createMcpServer(reqApi);
        await reqServer.connect(withoutSchemaDialect(transport));
        try {
          let parsedBody: unknown;
          if (req.method === "POST") {
            try {
              parsedBody = await readJsonBody(req);
            } catch {
              sendJsonRpcError(res, 400, null, -32700, "Parse error");
              return;
            }
            if (isDiscoverRequest(parsedBody)) {
              sendJsonRpcError(res, 200, parsedBody.id, -32601, "Method not found");
              return;
            }
          }
          await transport.handleRequest(req, res, parsedBody);
        } catch (err) {
          console.error("MCP handleRequest error:", err);
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: String(err) }));
          }
        }
        return;
      }

      res.writeHead(404);
      res.end("Not found");
    });

    httpServer.listen(HTTP_PORT, () => {
      console.error(
        `Flowsery Analytics MCP server (HTTP) listening on port ${HTTP_PORT}`,
      );
      console.error(`Connect with: https://your-domain/mcp`);
    });
  } else {
    const server = createMcpServer();
    const transport = new StdioServerTransport();
    await server.connect(withoutSchemaDialect(transport));
  }
};

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
