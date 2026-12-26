#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const os = require("os");

const API_BASE = "https://analytics.flowsery.com/analytics";
const CONFIG_DIR = path.join(os.homedir(), ".config", "flowsery");
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");
const LOCAL_CONFIG = path.join(process.cwd(), ".flowsery", "config.json");
const ISSUE_STATUSES = ["open", "in_progress", "resolved", "suspended"];

let workspaceId = null;

const getApiKey = () => {
  if (process.env.FLOWSERY_API_KEY) return process.env.FLOWSERY_API_KEY;
  if (fs.existsSync(LOCAL_CONFIG)) {
    try {
      return JSON.parse(fs.readFileSync(LOCAL_CONFIG, "utf8")).apiKey;
    } catch {}
  }
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")).apiKey;
    } catch {}
  }
  return null;
};

const saveApiKey = (key, global = true) => {
  const dir = global ? CONFIG_DIR : path.join(process.cwd(), ".flowsery");
  const file = global ? CONFIG_FILE : LOCAL_CONFIG;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ apiKey: key }, null, 2));
};

const request = async (method, endpoint, body = null) => {
  const apiKey = getApiKey();
  if (!apiKey) {
    error(
      "No API token found. Run: ./scripts/flowsery.js setup --key flow_ws_xxxxx",
    );
    error("Get your API token at: https://flowsery.com/api-tokens");
    process.exit(1);
  }
  const url = `${API_BASE}${endpoint}`;
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
  if (workspaceId) headers["X-Workspace-Id"] = workspaceId;
  const options = { method, headers };
  if (body) options.body = JSON.stringify(body);

  const res = await fetch(url, options);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    error(`API error (${res.status}): ${JSON.stringify(data)}`);
    process.exit(1);
  }
  return data;
};

const output = (data) => {
  console.log(JSON.stringify(data, null, 2));
};

const error = (msg) => {
  console.error(`\x1b[31mError:\x1b[0m ${msg}`);
};

const info = (msg) => {
  console.error(`\x1b[36mInfo:\x1b[0m ${msg}`);
};

const parseArgs = (args) => {
  const parsed = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      const key = args[i].slice(2);
      const next = args[i + 1];
      if (!next || next.startsWith("--")) {
        parsed[key] = true;
      } else {
        parsed[key] = next;
        i++;
      }
    }
  }
  return parsed;
};

const buildQueryString = (parsed) => {
  const params = new URLSearchParams();
  if (parsed.websiteId || parsed["website-id"])
    params.set("websiteId", parsed.websiteId || parsed["website-id"]);
  if (parsed.domain) params.set("domain", parsed.domain);
  if (parsed.startAt || parsed["start-at"])
    params.set("startAt", parsed.startAt || parsed["start-at"]);
  if (parsed.endAt || parsed["end-at"])
    params.set("endAt", parsed.endAt || parsed["end-at"]);
  if (parsed.timezone) params.set("timezone", parsed.timezone);
  if (parsed.limit) params.set("limit", parsed.limit);
  if (parsed.offset) params.set("offset", parsed.offset);

  const filterKeys = [
    "filter_country",
    "filter_region",
    "filter_city",
    "filter_device",
    "filter_browser",
    "filter_os",
    "filter_referrer",
    "filter_ref",
    "filter_source",
    "filter_via",
    "filter_utm_source",
    "filter_utm_medium",
    "filter_utm_campaign",
    "filter_utm_term",
    "filter_utm_content",
    "filter_page",
    "filter_hostname",
    "filter_entry_page",
    "filter_channel",
    "filter_goal",
  ];
  for (const key of filterKeys) {
    const dashKey = key.replace(/_/g, "-");
    if (parsed[key]) params.set(key, parsed[key]);
    else if (parsed[dashKey]) params.set(key, parsed[dashKey]);
  }

  const qs = params.toString();
  return qs ? `?${qs}` : "";
};

const addWebsiteSelectorToBody = (parsed, body) => {
  if (parsed.websiteId || parsed["website-id"]) {
    body.websiteId = parsed.websiteId || parsed["website-id"];
  }
  if (parsed.domain) body.domain = parsed.domain;
};

const addTrackingContextToBody = (parsed, body) => {
  const sessionUid = parsed["session-uid"] || parsed.sessionUid;
  if (sessionUid && sessionUid !== true) body.sessionUid = sessionUid;
  if (parsed.timezone && parsed.timezone !== true)
    body.timezone = parsed.timezone;
};

const addWebsiteSelectorToParams = (parsed, params) => {
  if (parsed.websiteId || parsed["website-id"]) {
    params.set("websiteId", parsed.websiteId || parsed["website-id"]);
  }
  if (parsed.domain) params.set("domain", parsed.domain);
};

const buildIssueListQueryString = (parsed) => {
  const params = new URLSearchParams();
  addWebsiteSelectorToParams(parsed, params);
  for (const key of ["status", "severity", "search", "sort", "limit", "offset"]) {
    if (parsed[key] && parsed[key] !== true) params.set(key, parsed[key]);
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
};

const buildWebsiteSelectorQueryString = (parsed) => {
  const params = new URLSearchParams();
  addWebsiteSelectorToParams(parsed, params);
  const qs = params.toString();
  return qs ? `?${qs}` : "";
};

const COMMANDS = {
  setup: async (args) => {
    const parsed = parseArgs(args);
    const key = parsed.key || parsed["api-key"];
    if (!key) {
      error("Usage: ./scripts/flowsery.js setup --key flow_ws_xxxxx");
      error("Get your API token at: https://flowsery.com/api-tokens");
      process.exit(1);
    }
    const global = !parsed.local;
    saveApiKey(key, global);
    info(`API token saved ${global ? "globally" : "locally"}.`);
    output({ status: "configured", location: global ? "global" : "local" });
  },

  websites: async () => {
    const data = await request("GET", "/api/v1/websites");
    output(data);
  },

  workspaces: async () => {
    const data = await request("GET", "/api/v1/workspaces");
    output(data);
  },

  metadata: async (args) => {
    const parsed = parseArgs(args);
    const qs = buildQueryString(parsed);
    const data = await request("GET", `/api/v1/metadata${qs}`);
    output(data);
  },

  overview: async (args) => {
    const parsed = parseArgs(args);
    const qs = buildQueryString(parsed);
    const data = await request("GET", `/api/v1/overview${qs}`);
    output(data);
  },

  timeseries: async (args) => {
    const parsed = parseArgs(args);
    const extra = new URLSearchParams();
    if (parsed.interval) extra.set("interval", parsed.interval);
    const qs = buildQueryString(parsed);
    const extraQs = extra.toString();
    const fullQs = [qs.replace("?", ""), extraQs].filter(Boolean).join("&");
    const data = await request(
      "GET",
      `/api/v1/timeseries${fullQs ? `?${fullQs}` : ""}`,
    );
    output(data);
  },

  realtime: async (args) => {
    const parsed = parseArgs(args);
    const qs = buildQueryString(parsed);
    const data = await request("GET", `/api/v1/realtime${qs}`);
    output(data);
  },

  "realtime:map": async (args) => {
    const parsed = parseArgs(args);
    const qs = buildQueryString(parsed);
    const data = await request("GET", `/api/v1/realtime/map${qs}`);
    output(data);
  },

  pages: async (args) => {
    const parsed = parseArgs(args);
    const qs = buildQueryString(parsed);
    const data = await request("GET", `/api/v1/pages${qs}`);
    output(data);
  },

  referrers: async (args) => {
    const parsed = parseArgs(args);
    const qs = buildQueryString(parsed);
    const data = await request("GET", `/api/v1/referrers${qs}`);
    output(data);
  },

  countries: async (args) => {
    const parsed = parseArgs(args);
    const qs = buildQueryString(parsed);
    const data = await request("GET", `/api/v1/countries${qs}`);
    output(data);
  },

  regions: async (args) => {
    const parsed = parseArgs(args);
    const qs = buildQueryString(parsed);
    const data = await request("GET", `/api/v1/regions${qs}`);
    output(data);
  },

  cities: async (args) => {
    const parsed = parseArgs(args);
    const qs = buildQueryString(parsed);
    const data = await request("GET", `/api/v1/cities${qs}`);
    output(data);
  },

  devices: async (args) => {
    const parsed = parseArgs(args);
    const qs = buildQueryString(parsed);
    const data = await request("GET", `/api/v1/devices${qs}`);
    output(data);
  },

  browsers: async (args) => {
    const parsed = parseArgs(args);
    const qs = buildQueryString(parsed);
    const data = await request("GET", `/api/v1/browsers${qs}`);
    output(data);
  },

  "operating-systems": async (args) => {
    const parsed = parseArgs(args);
    const qs = buildQueryString(parsed);
    const data = await request("GET", `/api/v1/operating-systems${qs}`);
    output(data);
  },

  campaigns: async (args) => {
    const parsed = parseArgs(args);
    const qs = buildQueryString(parsed);
    const data = await request("GET", `/api/v1/campaigns${qs}`);
    output(data);
  },

  hostnames: async (args) => {
    const parsed = parseArgs(args);
    const qs = buildQueryString(parsed);
    const data = await request("GET", `/api/v1/hostnames${qs}`);
    output(data);
  },

  channels: async (args) => {
    const parsed = parseArgs(args);
    const qs = buildQueryString(parsed);
    const data = await request("GET", `/api/v1/channels${qs}`);
    output(data);
  },

  goals: async (args) => {
    const parsed = parseArgs(args);
    const qs = buildQueryString(parsed);
    const data = await request("GET", `/api/v1/goals${qs}`);
    output(data);
  },

  breakdown: async (args) => {
    const parsed = parseArgs(args);
    if (!parsed.dimension) {
      error(
        "Usage: ./scripts/flowsery.js breakdown --dimension <dim> [--startAt ...] [--limit ...]",
      );
      error(
        "Dimensions: device, page, entry_page, exit_link, hostname, referrer, channel, campaign, goal, country, region, city, browser, browser_version, os, os_version, utm_source, utm_medium, utm_campaign, utm_term, utm_content, ref, source, via, all_params",
      );
      process.exit(1);
    }
    const extra = new URLSearchParams();
    extra.set("dimension", parsed.dimension);
    const qs = buildQueryString(parsed);
    const extraQs = extra.toString();
    const fullQs = [qs.replace("?", ""), extraQs].filter(Boolean).join("&");
    const data = await request(
      "GET",
      `/api/v1/breakdown${fullQs ? `?${fullQs}` : ""}`,
    );
    output(data);
  },

  issues: async (args) => {
    const parsed = parseArgs(args);
    const qs = buildIssueListQueryString(parsed);
    const data = await request("GET", `/api/v1/issues${qs}`);
    output(data);
  },

  "issues:get": async (args) => {
    const parsed = parseArgs(args);
    if (!parsed.id || parsed.id === true) {
      error(
        "Usage: ./scripts/flowsery.js issues:get --id <issue_id> [--website-id <id> | --domain example.com]",
      );
      process.exit(1);
    }
    const qs = buildWebsiteSelectorQueryString(parsed);
    const data = await request(
      "GET",
      `/api/v1/issues/${encodeURIComponent(parsed.id)}${qs}`,
    );
    output(data);
  },

  "issues:update": async (args) => {
    const parsed = parseArgs(args);
    if (
      !parsed.id ||
      parsed.id === true ||
      !ISSUE_STATUSES.includes(parsed.status)
    ) {
      error(
        `Usage: ./scripts/flowsery.js issues:update --id <issue_id> --status <${ISSUE_STATUSES.join("|")}> [--website-id <id> | --domain example.com]`,
      );
      process.exit(1);
    }
    const qs = buildWebsiteSelectorQueryString(parsed);
    const data = await request(
      "PATCH",
      `/api/v1/issues/${encodeURIComponent(parsed.id)}${qs}`,
      { status: parsed.status },
    );
    output(data);
  },

  visitor: async (args) => {
    const parsed = parseArgs(args);
    if (!parsed.id) {
      error(
        "Usage: ./scripts/flowsery.js visitor --id <visitor_id> [--website-id <id> | --domain example.com]",
      );
      process.exit(1);
    }
    const qs = buildQueryString(parsed);
    const data = await request("GET", `/api/v1/visitors/${parsed.id}${qs}`);
    output(data);
  },

  "goals:create": async (args) => {
    const parsed = parseArgs(args);
    if (!parsed.name) {
      error(
        'Usage: ./scripts/flowsery.js goals:create --name "goal_name" --visitor-uid <uid> [--session-uid <uid>] [--timezone <IANA>] [--metadata \'{"key":"val"}\']',
      );
      process.exit(1);
    }
    const body = { name: parsed.name };
    addWebsiteSelectorToBody(parsed, body);
    if (parsed["visitor-uid"] || parsed.visitorUid) {
      body.visitorUid = parsed["visitor-uid"] || parsed.visitorUid;
    }
    addTrackingContextToBody(parsed, body);
    if (parsed.metadata) {
      try {
        body.metadata = JSON.parse(parsed.metadata);
      } catch {
        error("Invalid JSON in --metadata");
        process.exit(1);
      }
    }
    const data = await request("POST", "/api/v1/goals", body);
    output(data);
  },

  "goals:delete": async (args) => {
    const parsed = parseArgs(args);
    const params = new URLSearchParams();
    addWebsiteSelectorToParams(parsed, params);
    let hasDeleteFilter = false;
    if (parsed["visitor-id"] || parsed.visitorId)
      params.set("visitorId", parsed["visitor-id"] || parsed.visitorId);
    if (parsed["visitor-id"] || parsed.visitorId) hasDeleteFilter = true;
    if (parsed.name) {
      params.set("name", parsed.name);
      hasDeleteFilter = true;
    }
    if (parsed.startAt || parsed["start-at"]) {
      params.set("startAt", parsed.startAt || parsed["start-at"]);
      hasDeleteFilter = true;
    }
    if (parsed.endAt || parsed["end-at"]) {
      params.set("endAt", parsed.endAt || parsed["end-at"]);
      hasDeleteFilter = true;
    }
    const qs = params.toString();
    if (!hasDeleteFilter) {
      error(
        "At least one filter required: --visitor-id, --name, --start-at, --end-at",
      );
      process.exit(1);
    }
    const data = await request("DELETE", `/api/v1/goals?${qs}`);
    output(data);
  },

  "payments:create": async (args) => {
    const parsed = parseArgs(args);
    const amount = Number(parsed.amount);
    if (
      parsed.amount === undefined ||
      parsed.amount === true ||
      !Number.isFinite(amount) ||
      !(parsed["transaction-id"] || parsed.transactionId)
    ) {
      error(
        "Usage: ./scripts/flowsery.js payments:create --amount 29.99 --transaction-id pay_123 [--currency USD] [--timestamp 2026-01-15T10:00:00Z] [--visitor-uid <uid>] [--session-uid <uid>] [--timezone <IANA>] [--customer-ip <ip>] [--customer-user-agent <ua>]",
      );
      process.exit(1);
    }
    const body = {
      amount,
      transactionId: parsed["transaction-id"] || parsed.transactionId,
    };
    if (parsed.currency && parsed.currency !== true)
      body.currency = parsed.currency;
    if (parsed.timestamp && parsed.timestamp !== true)
      body.timestamp = parsed.timestamp;
    addWebsiteSelectorToBody(parsed, body);
    if (parsed["visitor-uid"] || parsed.visitorUid)
      body.visitorUid = parsed["visitor-uid"] || parsed.visitorUid;
    if (parsed.email) body.email = parsed.email;
    if (parsed.name) body.name = parsed.name;
    if (parsed["customer-id"] || parsed.customerId)
      body.customerId = parsed["customer-id"] || parsed.customerId;
    if (parsed["customer-ip"] && parsed["customer-ip"] !== true)
      body.customerIp = parsed["customer-ip"];
    if (parsed["customer-user-agent"] && parsed["customer-user-agent"] !== true)
      body.customerUserAgent = parsed["customer-user-agent"];
    addTrackingContextToBody(parsed, body);
    if (parsed.renewal) body.isRenewal = true;
    if (parsed.refund) body.isRefund = true;
    const data = await request("POST", "/api/v1/payments", body);
    output(data);
  },

  "payments:delete": async (args) => {
    const parsed = parseArgs(args);
    const params = new URLSearchParams();
    addWebsiteSelectorToParams(parsed, params);
    let hasDeleteFilter = false;
    if (parsed["transaction-id"] || parsed.transactionId) {
      params.set(
        "transactionId",
        parsed["transaction-id"] || parsed.transactionId,
      );
      hasDeleteFilter = true;
    }
    if (parsed["visitor-id"] || parsed.visitorId) {
      params.set("visitorId", parsed["visitor-id"] || parsed.visitorId);
      hasDeleteFilter = true;
    }
    if (parsed.startAt || parsed["start-at"]) {
      params.set("startAt", parsed.startAt || parsed["start-at"]);
      hasDeleteFilter = true;
    }
    if (parsed.endAt || parsed["end-at"]) {
      params.set("endAt", parsed.endAt || parsed["end-at"]);
      hasDeleteFilter = true;
    }
    const qs = params.toString();
    if (!hasDeleteFilter) {
      error(
        "At least one filter required: --transaction-id, --visitor-id, --start-at, --end-at",
      );
      process.exit(1);
    }
    const data = await request("DELETE", `/api/v1/payments?${qs}`);
    output(data);
  },

  help: async () => {
    output({
      name: "Flowsery Analytics Agent Skill",
      version: "1.0.0",
      commands: Object.keys(COMMANDS).filter((c) => c !== "help"),
      docs: "https://flowsery.com/docs/api-introduction",
      api_tokens: "https://flowsery.com/api-tokens",
      token_types: {
        workspace:
          "flow_ws_ API tokens can list/access every website in one account",
        website: "flow_ keys access one website only",
      },
      global_flags: {
        "--workspace <id>":
          "Id of the Flowsery account to work in, sent as X-Workspace-Id, for an OAuth sign-in that reaches several. List them with `workspaces`",
      },
    });
  },
};

const main = async () => {
  const command = process.argv[2] || "help";
  const args = process.argv.slice(3);
  const { workspace } = parseArgs(args);
  if (workspace === true) {
    error("--workspace needs an account id. Run: ./scripts/flowsery.js workspaces");
    process.exit(1);
  }
  if (workspace) workspaceId = workspace;

  if (!COMMANDS[command]) {
    error(`Unknown command: ${command}`);
    error(`Available: ${Object.keys(COMMANDS).join(", ")}`);
    process.exit(1);
  }

  try {
    await COMMANDS[command](args);
  } catch (err) {
    error(err.message);
    process.exit(1);
  }
};

main();
