const cds = require('@sap/cds');
const path = require('path');

// =============================================================================
// CommonJS → ES Module bridge
// CAP runs as CommonJS, but our orchestrator + tools.js are ES modules.
// We use dynamic import() (which works in CJS) to load them at first use.
// =============================================================================
let orchestratorPromise = null;
function loadOrchestrator() {
  if (!orchestratorPromise) {
    const orchestratorPath = path.resolve(__dirname, '../mcp-server/ai-orchestrator.js');
    // Convert to file:// URL for dynamic import
    const url = 'file://' + orchestratorPath;
    orchestratorPromise = import(url);
  }
  return orchestratorPromise;
}

// Load .env from mcp-server/ where the API key lives
require('dotenv').config({ path: path.resolve(__dirname, '../mcp-server/.env') });

module.exports = cds.service.impl(async function () {

  console.log('[ai-assistant-service.js] Loading');

  // ============================================================================
  // ACTION: analyzeTicket
  // ============================================================================
  this.on('analyzeTicket', async (req) => {
    const { ticketID } = req.data;
    if (!ticketID) return req.error(400, 'ticketID is required');

    const { runAgent } = await loadOrchestrator();
    const userId = (req.user && req.user.id) || 'anonymous';

    const prompt =
      'Analyze ticket ' + ticketID + '. ' +
      'Use get_ticket_context first, then search related tickets if relevant. ' +
      'Respond with the structured format: DIAGNOSIS / ROOT_CAUSE / RECOMMENDATION / CONFIDENCE / RATIONALE. ' +
      'Do not file a new suggest_resolution if one already exists in the thread.';

    try {
      const result = await runAgent(prompt, { userId, sessionId: 'analyze-' + Date.now() });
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
  // Returns structured classification — UI can use this to auto-fill fields
  // ============================================================================
  this.on('triageTicket', async (req) => {
    const { ticketID } = req.data;
    if (!ticketID) return req.error(400, 'ticketID is required');

    const { runAgent } = await loadOrchestrator();
    const userId = (req.user && req.user.id) || 'anonymous';

    const prompt =
      'Triage ticket ' + ticketID + '. Use get_ticket_context to inspect it.\n\n' +
      'Respond with EXACTLY this format and nothing else (no preamble):\n' +
      'CATEGORY: <DELIVERY|BILLING|PRODUCT|RETURN|ACCOUNT|GENERAL>\n' +
      'PRIORITY: <LOW|MEDIUM|HIGH|CRITICAL>\n' +
      'ESCALATE: <YES|NO>\n' +
      'RATIONALE: <one paragraph>';

    try {
      const result = await runAgent(prompt, { userId, sessionId: 'triage-' + Date.now() });
      const text = result.text || '';

      // Parse Claude's structured output
      const cat   = (text.match(/CATEGORY:\s*(\w+)/i)   || [])[1] || 'GENERAL';
      const pri   = (text.match(/PRIORITY:\s*(\w+)/i)   || [])[1] || 'MEDIUM';
      const escY  = /ESCALATE:\s*YES/i.test(text);
      const rat   = (text.match(/RATIONALE:\s*([\s\S]+)$/i) || [])[1] || text;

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

    const { runAgent } = await loadOrchestrator();
    const userId = (req.user && req.user.id) || 'anonymous';

    // If a ticket ID is provided, hint to the AI that it's relevant
    const fullPrompt = ticketID
      ? `(Context: working on ticket ${ticketID})\n\n${message}`
      : message;

    try {
      const result = await runAgent(fullPrompt, { userId, sessionId: 'chat-' + Date.now() });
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
