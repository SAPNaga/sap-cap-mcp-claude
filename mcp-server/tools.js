import axios from 'axios';
import { z } from 'zod';
import { logger } from './logger.js';

// ============================================================================
// Transport — how tool handlers talk to the CAP service.
//
// Two modes:
//   1. HTTP (default)  — used by the standalone MCP server (server.js) which
//                        runs as a Claude Desktop subprocess, OUTSIDE the
//                        CAP process. Talks to CAP over the network.
//   2. In-process      — injected by ai-orchestrator.js when it runs INSIDE
//                        the CAP process. Calls CAP services directly via
//                        cds.connect.to(), preserving req.user / tenant
//                        context and avoiding an HTTP roundtrip per tool call.
//
// Each transport exposes a tiny shape compatible with axios:
//   transport.get(url)            → { data }
//   transport.post(url, body)     → { data }
// ============================================================================

function buildHttpTransport() {
  const CAP_BASE_URL = process.env.CAP_BASE_URL || 'http://localhost:4004';
  const CAP_USER = process.env.CAP_USER || '';
  const CAP_PASSWORD = process.env.CAP_PASSWORD || '';

  const auth = (CAP_USER && CAP_PASSWORD)
    ? { username: CAP_USER, password: CAP_PASSWORD }
    : undefined;

  return axios.create({
    baseURL: CAP_BASE_URL,
    auth,
    timeout: 15000,
    headers: { 'Content-Type': 'application/json' }
  });
}

// Default transport: HTTP. ai-orchestrator.js calls setTransport() at startup
// to swap in the in-process transport.
export let capClient = buildHttpTransport();

export function setTransport(transport) {
  capClient = transport;
  logger.info({ kind: transport.__kind || 'custom' }, 'tools.js transport set');
}

// ============================================================================
// PII masking — strip / redact fields before they cross the LLM boundary
// ============================================================================
export function sanitizeForLlm(obj) {
  if (obj == null) return obj;
  if (Array.isArray(obj)) return obj.map(sanitizeForLlm);
  if (typeof obj !== 'object') return obj;

  const cleaned = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key.startsWith('@') || key === 'IsActiveEntity' || key === 'HasActiveEntity'
        || key === 'HasDraftEntity' || key === 'createdBy' || key === 'modifiedBy') {
      continue;
    }
    if (key === 'phone' && typeof value === 'string') {
      cleaned[key] = value.length > 4 ? '***-***-' + value.slice(-4) : '***';
      continue;
    }
    cleaned[key] = sanitizeForLlm(value);
  }
  return cleaned;
}

// ============================================================================
// Helper: build OData function URL with optional params
// - Omits unset parameters entirely (passing literal 'null' for a UUID is
//   not valid OData v4 and causes a 400 before the handler is reached).
// - URL-encodes string values after doubling embedded single quotes.
// ============================================================================
function buildSearchTicketsUrl({ query, status, priority, customerId, limit }) {
  const odataString = (v) => encodeURIComponent(String(v).replace(/'/g, "''"));

  const parts = [];
  if (query)      parts.push(`query='${odataString(query)}'`);
  if (status)     parts.push(`status='${odataString(status)}'`);
  if (priority)   parts.push(`priority='${odataString(priority)}'`);
  if (customerId) parts.push(`customerID=${customerId}`); // UUID, no quotes in OData v4
  parts.push(`limit=${Math.min(parseInt(limit, 10) || 20, 100)}`);

  return `/support/searchTickets(${parts.join(',')})`;
}

// ============================================================================
// TOOL: get_ticket_context
// ============================================================================
const getTicketContextSchema = z.object({
  ticketId: z.string().uuid()
});

async function getTicketContextHandler(input) {
  const v = getTicketContextSchema.parse(input);
  logger.info({ tool: 'get_ticket_context', ticketId: v.ticketId }, 'invoked');
  const { data } = await capClient.get(
    `/support/getTicketContext(ticketID=${encodeURIComponent(v.ticketId)})`
  );
  return sanitizeForLlm(data);
}

// ============================================================================
// TOOL: search_tickets
// ============================================================================
const searchTicketsSchema = z.object({
  query: z.string().optional(),
  status: z.enum(['OPEN', 'IN_PROGRESS', 'WAITING_CUSTOMER', 'RESOLVED', 'CLOSED', 'ESCALATED']).optional(),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']).optional(),
  customerId: z.string().uuid().optional(),
  limit: z.number().int().min(1).max(100).optional()
});

async function searchTicketsHandler(input) {
  const v = searchTicketsSchema.parse(input);
  logger.info({ tool: 'search_tickets', input: v }, 'invoked');
  const url = buildSearchTicketsUrl(v);
  const { data } = await capClient.get(url);
  return sanitizeForLlm(data.value || data);
}

// ============================================================================
// TOOL: add_ticket_comment
// ============================================================================
const addCommentSchema = z.object({
  ticketId: z.string().uuid(),
  message: z.string().min(1),
  authorName: z.string().optional()
});

async function addCommentHandler(input) {
  const v = addCommentSchema.parse(input);
  logger.info({ tool: 'add_ticket_comment', ticketId: v.ticketId }, 'invoked');
  const { data } = await capClient.post(
    `/support/Tickets(${encodeURIComponent(v.ticketId)})/SupportService.addComment`,
    {
      message: v.message,
      authorName: v.authorName || 'AI Assistant',
      authorType: 'AI'
    }
  );
  return sanitizeForLlm(data);
}

// ============================================================================
// TOOL: update_ticket_status
// ============================================================================
const updateStatusSchema = z.object({
  ticketId: z.string().uuid(),
  newStatus: z.enum(['OPEN', 'IN_PROGRESS', 'WAITING_CUSTOMER', 'CLOSED', 'ESCALATED']),
  note: z.string().optional()
});

async function updateStatusHandler(input) {
  const v = updateStatusSchema.parse(input);
  logger.info({ tool: 'update_ticket_status', ticketId: v.ticketId, newStatus: v.newStatus }, 'invoked');
  const { data } = await capClient.post(
    `/support/Tickets(${encodeURIComponent(v.ticketId)})/SupportService.updateStatus`,
    { newStatus: v.newStatus, note: v.note || '' }
  );
  return sanitizeForLlm(data);
}

// ============================================================================
// TOOL: escalate_ticket
// ============================================================================
const escalateSchema = z.object({
  ticketId: z.string().uuid(),
  reason: z.string().min(1)
});

async function escalateHandler(input) {
  const v = escalateSchema.parse(input);
  logger.info({ tool: 'escalate_ticket', ticketId: v.ticketId }, 'invoked');
  const { data } = await capClient.post(
    `/support/Tickets(${encodeURIComponent(v.ticketId)})/SupportService.escalate`,
    { reason: v.reason }
  );
  return sanitizeForLlm(data);
}

// ============================================================================
// TOOL: suggest_resolution
// IMPORTANT: This does NOT close the ticket. Only humans can transition to RESOLVED.
// The AI writes a comment marked [AI SUGGESTION] and sets aiSuggested=true via comment.
// ============================================================================
const suggestResolutionSchema = z.object({
  ticketId: z.string().uuid(),
  suggestedResolution: z.string().min(1),
  reasoning: z.string().optional(),
  confidence: z.enum(['LOW', 'MEDIUM', 'HIGH']).optional()
});

async function suggestResolutionHandler(input) {
  const v = suggestResolutionSchema.parse(input);
  logger.info({ tool: 'suggest_resolution', ticketId: v.ticketId, confidence: v.confidence }, 'invoked');
  const conf = v.confidence || 'MEDIUM';
  const reasoningLine = v.reasoning ? `\n\nReasoning: ${v.reasoning}` : '';
  const message =
    `[AI SUGGESTION — confidence: ${conf}]\n\n` +
    `Proposed resolution: ${v.suggestedResolution}` +
    reasoningLine +
    `\n\n*Awaiting human review. The AI cannot close tickets.*`;

  const { data } = await capClient.post(
    `/support/Tickets(${encodeURIComponent(v.ticketId)})/SupportService.addComment`,
    { message, authorName: 'Claude AI', authorType: 'AI' }
  );
  return {
    accepted: true,
    note: 'Suggestion recorded as a comment. A human agent must review and decide whether to resolve.',
    comment: sanitizeForLlm(data)
  };
}

// ============================================================================
// TOOL: get_customer_summary
// ============================================================================
const getCustomerSchema = z.object({
  customerId: z.string().uuid()
});

async function getCustomerHandler(input) {
  const v = getCustomerSchema.parse(input);
  logger.info({ tool: 'get_customer_summary', customerId: v.customerId }, 'invoked');
  const { data } = await capClient.get(
    `/support/Customers(${encodeURIComponent(v.customerId)})`
  );
  return sanitizeForLlm(data);
}

// ============================================================================
// TOOL: get_order
// ============================================================================
const getOrderSchema = z.object({
  orderId: z.string().uuid()
});

async function getOrderHandler(input) {
  const v = getOrderSchema.parse(input);
  logger.info({ tool: 'get_order', orderId: v.orderId }, 'invoked');
  const { data } = await capClient.get(
    `/support/Orders(${encodeURIComponent(v.orderId)})?$expand=items`
  );
  return sanitizeForLlm(data);
}

// ============================================================================
// TOOL: get_analytics
// ============================================================================
const getAnalyticsSchema = z.object({}).optional();

async function getAnalyticsHandler() {
  logger.info({ tool: 'get_analytics' }, 'invoked');
  const { data } = await capClient.get('/support/getTicketAnalytics()');
  return sanitizeForLlm(data);
}

// ============================================================================
// TOOLS catalog — exported for both server.js and ai-orchestrator.js
// ============================================================================
export const TOOLS = [
  {
    name: 'get_ticket_context',
    description:
      'Returns full context about a support ticket: customer, related order (if any), ' +
      'comment history, and a prose summary. ALWAYS call this BEFORE suggesting a resolution ' +
      'or action on a ticket.',
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: { type: 'string', format: 'uuid', description: 'The UUID of the ticket' }
      },
      required: ['ticketId']
    },
    handler: getTicketContextHandler
  },
  {
    name: 'search_tickets',
    description:
      'Search tickets by free-text query (matches subject/description/ticketNumber), ' +
      'status, priority, or customer. Use this to find related/duplicate tickets ' +
      'before suggesting a resolution. Returns up to 20 matches by default.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Free-text query (matches subject, description, ticketNumber)' },
        status: { type: 'string', enum: ['OPEN', 'IN_PROGRESS', 'WAITING_CUSTOMER', 'RESOLVED', 'CLOSED', 'ESCALATED'] },
        priority: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] },
        customerId: { type: 'string', format: 'uuid' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }
      }
    },
    handler: searchTicketsHandler
  },
  {
    name: 'add_ticket_comment',
    description:
      'Append a comment to a ticket. Use this for clarifications or to record your reasoning. ' +
      'Comments from this tool are tagged authorType=AI for audit purposes. ' +
      'For proposing a resolution to the agent, use suggest_resolution instead.',
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: { type: 'string', format: 'uuid' },
        message: { type: 'string', minLength: 1 },
        authorName: { type: 'string', description: 'Defaults to "AI Assistant"' }
      },
      required: ['ticketId', 'message']
    },
    handler: addCommentHandler
  },
  {
    name: 'update_ticket_status',
    description:
      'Change a ticket\'s status (except RESOLVED, which only humans can set). ' +
      'Useful for moving tickets to IN_PROGRESS or WAITING_CUSTOMER as the conversation evolves. ' +
      'CANNOT set status to RESOLVED — use suggest_resolution if you believe a ticket should be resolved.',
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: { type: 'string', format: 'uuid' },
        newStatus: { type: 'string', enum: ['OPEN', 'IN_PROGRESS', 'WAITING_CUSTOMER', 'CLOSED', 'ESCALATED'] },
        note: { type: 'string', description: 'Optional note explaining the status change' }
      },
      required: ['ticketId', 'newStatus']
    },
    handler: updateStatusHandler
  },
  {
    name: 'escalate_ticket',
    description:
      'Escalate a ticket to CRITICAL priority and ESCALATED status. ' +
      'Use this when: customer threatens legal action, indicates churn risk, mentions outage, ' +
      'or when a previous agent response failed to resolve. Always provide a clear reason.',
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: { type: 'string', format: 'uuid' },
        reason: { type: 'string', minLength: 1, description: 'Why this ticket needs senior attention' }
      },
      required: ['ticketId', 'reason']
    },
    handler: escalateHandler
  },
  {
    name: 'suggest_resolution',
    description:
      'Propose a resolution to a ticket. The AI CANNOT close tickets — only humans can. ' +
      'This tool writes a clearly-marked AI suggestion comment for human review, including ' +
      'your proposed resolution, optional reasoning, and confidence level. ' +
      'Use this AFTER you have called get_ticket_context and reviewed the situation.',
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: { type: 'string', format: 'uuid' },
        suggestedResolution: { type: 'string', minLength: 1, description: 'The resolution you propose' },
        reasoning: { type: 'string', description: 'Why this resolution is appropriate' },
        confidence: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH'] }
      },
      required: ['ticketId', 'suggestedResolution']
    },
    handler: suggestResolutionHandler
  },
  {
    name: 'get_customer_summary',
    description:
      'Returns customer master data: name, email, tier (STANDARD/GOLD/PLATINUM), country, ' +
      'total spent, and join date. Use to understand who the customer is and how to prioritize.',
    inputSchema: {
      type: 'object',
      properties: {
        customerId: { type: 'string', format: 'uuid' }
      },
      required: ['customerId']
    },
    handler: getCustomerHandler
  },
  {
    name: 'get_order',
    description:
      'Returns an order with its line items expanded. Useful when a ticket references an order ' +
      'and you need details about products purchased, quantities, prices, and current status.',
    inputSchema: {
      type: 'object',
      properties: {
        orderId: { type: 'string', format: 'uuid' }
      },
      required: ['orderId']
    },
    handler: getOrderHandler
  },
  {
    name: 'get_analytics',
    description:
      'Returns aggregate ticket statistics: total tickets, open count, critical-open count, ' +
      'and breakdowns by status / priority / category. Use for trend questions and dashboards.',
    inputSchema: {
      type: 'object',
      properties: {}
    },
    handler: getAnalyticsHandler
  }
];

export function getTool(name) {
  return TOOLS.find(t => t.name === name);
}