export const MCP_PROTOCOL_VERSION = '2025-03-26';

export const COINBOX_BRIDGE_TOOLS = [
  {
    name: 'list_coinbox_games',
    description:
      'List all web games registered in Coinbox with their gameId, name, repoPath, active status, and dedicated Cloudflare Worker / telemetry mode.',
    inputSchema: { type: 'object', properties: {} },
  },
];

export const MCP_TOOLS = [
  {
    name: 'get_telemetry_overview',
    description:
      'Unified KPI overview across all platforms: sessions, unique users, avg/p50/p90/p95 playtime, bounce breakdown, true D1/D3/D7 cohort retention, ads/play & fill rate, per-platform/per-version splits, and event inventory.',
    inputSchema: {
      type: 'object',
      properties: {
        gameId: { type: 'string', description: 'Optional game ID filter' },
        dateFrom: { type: 'string', description: 'YYYY-MM-DD (UTC)' },
        dateTo: { type: 'string', description: 'YYYY-MM-DD (UTC)' },
        platform: { type: 'string', description: 'Optional platform filter' },
        gameVersion: { type: 'string', description: 'Optional build version filter' },
      },
    },
  },
  {
    name: 'get_ab_experiment_report',
    description:
      'A/B/N experiment comparison per arm: users, sessions, avg/p50 playtime, bounce rate, ads/play, error sessions, and optional conversionEvent rate.',
    inputSchema: {
      type: 'object',
      properties: {
        gameId: { type: 'string' },
        dateFrom: { type: 'string' },
        dateTo: { type: 'string' },
        experimentId: { type: 'string', description: 'Optional specific experiment ID' },
        conversionEvent: { type: 'string', description: 'Optional event name to measure per-session conversion rate' },
        platform: { type: 'string' },
        gameVersion: { type: 'string' },
      },
    },
  },
  {
    name: 'get_event_analytics',
    description:
      'Detailed analytics for one event. For performance_sample returns FPS/frame-time/stutter percentiles. For other events discovers field coverage/stats or top categorical values when fieldName is given.',
    inputSchema: {
      type: 'object',
      required: ['eventName'],
      properties: {
        gameId: { type: 'string' },
        dateFrom: { type: 'string' },
        dateTo: { type: 'string' },
        eventName: { type: 'string' },
        fieldName: { type: 'string' },
        platform: { type: 'string' },
        gameVersion: { type: 'string' },
        abGroup: { type: 'string' },
      },
    },
  },
  {
    name: 'get_timeseries',
    description:
      'Daily (1d) or 30-minute (30m) volume timeseries: sessions, unique users, events, ads, bounce rate, and error sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        gameId: { type: 'string' },
        dateFrom: { type: 'string' },
        dateTo: { type: 'string' },
        granularity: { type: 'string', enum: ['30m', '1d'] },
        platform: { type: 'string' },
        gameVersion: { type: 'string' },
      },
    },
  },
  {
    name: 'get_session_facts',
    description:
      'Paginated anonymized session journeys with exact millisecond offset_ms timestamps, platform, viewport, A/B group, bounce/error flags, and replay availability.',
    inputSchema: {
      type: 'object',
      properties: {
        gameId: { type: 'string' },
        dateFrom: { type: 'string' },
        dateTo: { type: 'string' },
        userRef: { type: 'string' },
        sessionRef: { type: 'string' },
        eventName: { type: 'string' },
        platform: { type: 'string' },
        bouncedOnly: { type: 'boolean' },
        hasReplayOnly: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        offset: { type: 'integer', minimum: 0 },
      },
    },
  },
  {
    name: 'get_game_errors',
    description: 'Grouped client error reports ranked by affected players and sessions across all platforms.',
    inputSchema: {
      type: 'object',
      properties: {
        gameId: { type: 'string' },
        dateFrom: { type: 'string' },
        dateTo: { type: 'string' },
        platform: { type: 'string' },
        gameVersion: { type: 'string' },
        type: { type: 'string' },
        search: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  },
  {
    name: 'get_game_error',
    description: 'Detailed stack trace, source location, and masked message variants for one error fingerprint.',
    inputSchema: {
      type: 'object',
      required: ['fingerprint'],
      properties: {
        gameId: { type: 'string' },
        fingerprint: { type: 'string' },
        dateFrom: { type: 'string' },
        dateTo: { type: 'string' },
      },
    },
  },
  {
    name: 'get_replay_trace',
    description: 'Retrieve the full anonymized replay_init + replay_chunk trace for a userRef or sessionRef.',
    inputSchema: {
      type: 'object',
      properties: {
        gameId: { type: 'string' },
        userRef: { type: 'string' },
        sessionRef: { type: 'string' },
      },
    },
  },
  {
    name: 'run_readonly_sql',
    description:
      'Execute a single read-only SELECT / WITH SQLite query against the unified telemetry database (tables: users, sessions, events, perf_samples, error_groups, error_occurrences, replay_inits, replay_chunks). Capped at 200 rows.',
    inputSchema: {
      type: 'object',
      required: ['sql'],
      properties: {
        sql: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
  },
];

export function callMcpTool(store, name, args = {}) {
  switch (name) {
    case 'get_telemetry_overview':
      return store.getOverview(args);
    case 'get_ab_experiment_report':
      return store.getAbExperimentReport(args);
    case 'get_event_analytics':
      return store.getEventAnalytics(args);
    case 'get_timeseries':
      return store.getTimeseries(args);
    case 'get_session_facts':
      return store.getSessionFacts(args);
    case 'get_game_errors':
      return store.getGameErrors(args);
    case 'get_game_error':
      return store.getGameError(args);
    case 'get_replay_trace':
      return store.getReplayTrace(args);
    case 'run_readonly_sql':
      return store.runReadonlySql(args);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export function handleMcpMessage(store, msg) {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;

  if (method === 'notifications/initialized') return null;
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'coinbox-telemetry', version: '1.0.0' },
      },
    };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
  }
  if (method === 'tools/call') {
    try {
      const data = callMcpTool(store, params?.name, params?.arguments || {});
      return {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: err?.message || String(err) }) }],
        },
      };
    }
  }
  if (id !== undefined) {
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
  return null;
}

export async function handleMcpMessageAsync(store, msg) {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;

  if (method === 'notifications/initialized') return null;
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'coinbox-telemetry', version: '1.0.0' },
      },
    };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
  }
  if (method === 'tools/call') {
    try {
      const data = await callMcpTool(store, params?.name, params?.arguments || {});
      return {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: err?.message || String(err) }) }],
        },
      };
    }
  }
  if (id !== undefined) {
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
  return null;
}

export const ALL_COINBOX_MCP_TOOLS = [...COINBOX_BRIDGE_TOOLS, ...MCP_TOOLS];
