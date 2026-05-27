const cds = require('@sap/cds');
const path = require('path');

// Load .env from mcp-server/ where the API key lives
require('dotenv').config({ path: path.resolve(__dirname, '../mcp-server/.env') });

// =============================================================================
// CommonJS → ES Module bridge
// CAP runs as CommonJS, but our orchestrator + tools.js are ES modules.
// We use dynamic import() (which works in CJS) to load them at first use.
// =============================================================================
let modulesPromise = null;
async function loadModules() {
  if (!modulesPromise) {
    const orchestratorUrl = 'file://' + path.resolve(__dirname, '../mcp-server/ai-orchestrator.js');
    const toolsUrl        = 'file://' + path.resolve(__dirname, '../mcp-server/tools.js');
    modulesPromise = Promise.all([import(orchestratorUrl), import(toolsUrl)])
      .then(([orch, tools]) => ({ orch, tools }));
  }
  return modulesPromise;
}

// =============================================================================
// In-process transport: routes tool calls through cds.connect.to() instead of
// HTTP. Translates the OData-shaped URLs the tools build into direct service
// calls, preserving req.user / tenant context and skipping a network hop.
// =============================================================================
function buildInProcessTransport(SupportService) {
  const BOUND_ACTION_RE  = /^\/support\/Tickets\(([^)]+)\)\/SupportService\.(\w+)$/;
  const ENTITY_BY_KEY_RE = /^\/support\/(\w+)\(([^)]+)\)(\?.*)?$/;
  const FUNCTION_RE      = /^\/support\/(\w+)\((.*)\)$/;

  const cleanKey = (s) => decodeURIComponent(String(s).replace(/^'|'$/g, ''));

  const parseFunctionParams = (raw) => {
    const out = {};
    if (!raw) return out;
    for (const pair of raw.split(',')) {
      const eq = pair.indexOf('=');
      if (eq === -1) continue;
      const k = pair.slice(0, eq).trim();
      let v = pair.slice(eq + 1).trim();
      if (v.startsWith("'") && v.endsWith("'")) {
        v = decodeURIComponent(v.slice(1, -1).replace(/''/g, "'"));
      } else if (/^-?\d+$/.test(v)) {
        v = parseInt(v, 10);
      }
      out[k] = v;
    }
    return out;
  };

  async function get(url) {
    let m;

    // Functions: getTicketContext / searchTickets / getTicketAnalytics
    if ((m = url.match(FUNCTION_RE))) {
      const fnName = m[1];
      if (fnName === 'getTicketContext' || fnName === 'searchTickets' ||
          fnName === 'getTicketAnalytics') {
        const params = parseFunctionParams(m[2]);
        const data = await SupportService.send({ event: fnName, data: params });
        return { data: Array.isArray(data) ? { value: data } : data };
      }
    }

    // Read by key — /support/Customers(<uuid>) etc.
    if ((m = url.match(ENTITY_BY_KEY_RE))) {
      const entityName = m[1];
      const key = cleanKey(m[2]);
      const query = m[3] || '';
      const expandMatch = query.match(/\$expand=([^&]+)/);
      const expand = expandMatch ? expandMatch[1].split(',') : null;

      let sel = SELECT.one.from(SupportService.entities[entityName]).where({ ID: key });
      if (expand) sel = sel.columns(['*', ...expand.map(e => ({ ref: [e], expand: ['*'] }))]);
      const data = await SupportService.run(sel);
      return { data };
    }

    throw new Error(`In-process transport: unsupported GET url ${url}`);
  }

  async function post(url, body) {
    const m = url.match(BOUND_ACTION_RE);
    if (m) {
      const ticketId = cleanKey(m[1]);
      const action = m[2];
      const data = await SupportService.send({
        event: action,
        entity: 'Tickets',
        params: [{ ID: ticketId }],
        data: body
      });
      return { data };
    }

    // Plain entity POST (used by audit logging: /support/AiInteractions)
     // Route through SupportService.send({ event: 'CREATE', ... }) instead of
    // raw INSERT, so CAP's `managed` aspect handlers run with a proper request
    // context — otherwise $now resolves to undefined and the insert throws.
    const entityMatch = url.match(/^\/support\/(\w+)$/);
    if (entityMatch) {
      const entityName = entityMatch[1];
      const data = await SupportService.send({
        event: 'CREATE',
        entity: entityName,
        data: body
      });
      return { data };
    }

    throw new Error(`In-process transport: unsupported POST url ${url}`);
  }

  return { get, post, __kind: 'in-process' };
}

module.exports = cds.service.impl(async function () {

  console.log('[ai-assistant-service.js] Loading');

  // Connect to the SupportService and wire the in-process transport into
  // tools.js exactly once. From then on every tool call from the orchestrator
  // runs as a direct service call — no HTTP roundtrip.
  let transportReady = null;
  const initTransport = async () => {
    if (!transportReady) {
      transportReady = (async () => {
        const { tools } = await loadModules();
        const SupportService = await cds.connect.to('SupportService');
        tools.setTransport(buildInProcessTransport(SupportService));
      })();
    }
    return transportReady;
  };

  // ============================================================================
  // ACTION: analyzeTicket
  // ============================================================================
  this.on('analyzeTicket', async (req) => {
    const { ticketID } = req.data;
    if (!ticketID) return req.error(400, 'ticketID is required');

    await initTransport();
    const { orch } = await loadModules();
    const userId = (req.user && req.user.id) || 'anonymous';

    const prompt =
      'Analyze ticket ' + ticketID + '. ' +
      'Use get_ticket_context first, then search related tickets if relevant. ' +
      'Respond with the structured format: DIAGNOSIS / ROOT_CAUSE / RECOMMENDATION / CONFIDENCE / RATIONALE. ' +
      'Do not file a new suggest_resolution if one already exists in the thread.';

    try {
      const result = await orch.runAgent(prompt, { userId, sessionId: 'analyze-' + Date.now() });
      return {
        text:         result.text,
        sessionId:    result.sessionId,
        durationMs:   result.durationMs,
        rounds:       result.rounds,
        inputTokens:  result.inputTokens,
        outputTokens: result.outputTokens,
        success:      result.success
      };
    } catch (err) {
      console.error('[analyzeTicket] error:', err);
      return req.error(500, 'AI analysis failed: ' + err.message);
    }
  });

  // ============================================================================
  // ACTION: triageTicket
  // ============================================================================
  this.on('triageTicket', async (req) => {
    const { ticketID } = req.data;
    if (!ticketID) return req.error(400, 'ticketID is required');

    await initTransport();
    const { orch } = await loadModules();
    const userId = (req.user && req.user.id) || 'anonymous';

    const prompt =
      'Triage ticket ' + ticketID + '. Use get_ticket_context to inspect it.\n\n' +
      'Respond with EXACTLY this format and nothing else (no preamble):\n' +
      'CATEGORY: <DELIVERY|BILLING|PRODUCT|RETURN|ACCOUNT|GENERAL>\n' +
      'PRIORITY: <LOW|MEDIUM|HIGH|CRITICAL>\n' +
      'ESCALATE: <YES|NO>\n' +
      'RATIONALE: <one paragraph>';

    try {
      const result = await orch.runAgent(prompt, { userId, sessionId: 'triage-' + Date.now() });
      const text = result.text || '';

      const cat  = (text.match(/CATEGORY:\s*(\w+)/i)   || [])[1] || 'GENERAL';
      const pri  = (text.match(/PRIORITY:\s*(\w+)/i)   || [])[1] || 'MEDIUM';
      const escY = /ESCALATE:\s*YES/i.test(text);
      const rat  = (text.match(/RATIONALE:\s*([\s\S]+)$/i) || [])[1] || text;

      return {
        category:       cat.toUpperCase(),
        priority:       pri.toUpperCase(),
        shouldEscalate: escY,
        rationale:      rat.trim(),
        sessionId:      result.sessionId
      };
    } catch (err) {
      console.error('[triageTicket] error:', err);
      return req.error(500, 'AI triage failed: ' + err.message);
    }
  });

  // ============================================================================
  // ACTION: chat — free-form
  // ============================================================================
  this.on('chat', async (req) => {
    const { message, ticketID } = req.data;
    if (!message || message.trim() === '') {
      return req.error(400, 'message is required');
    }

    await initTransport();
    const { orch } = await loadModules();
    const userId = (req.user && req.user.id) || 'anonymous';

    const fullPrompt = ticketID
      ? `(Context: working on ticket ${ticketID})\n\n${message}`
      : message;

    try {
      const result = await orch.runAgent(fullPrompt, { userId, sessionId: 'chat-' + Date.now() });
      return {
        text:         result.text,
        sessionId:    result.sessionId,
        durationMs:   result.durationMs,
        rounds:       result.rounds,
        inputTokens:  result.inputTokens,
        outputTokens: result.outputTokens,
        success:      result.success
      };
    } catch (err) {
      console.error('[chat] error:', err);
      return req.error(500, 'AI chat failed: ' + err.message);
    }
  });

});