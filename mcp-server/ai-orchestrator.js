import Anthropic from '@anthropic-ai/sdk';
import { TOOLS, capClient } from './tools.js';
import { logger } from './logger.js';

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = process.env.CLAUDE_MODEL || 'claude-opus-4-7';
const MAX_TOOL_ROUNDS = parseInt(process.env.MAX_TOOL_ROUNDS || '8', 10);
const MAX_TOKENS = parseInt(process.env.MAX_TOKENS || '2000', 10);

// ============================================================================
// SYSTEM PROMPT — defines who Claude is and what guardrails apply
// ============================================================================
const SYSTEM_PROMPT = `You are an AI support analyst embedded in an SAP customer-support system.

Your job: help support agents triage and analyze tickets quickly. You have read access to tickets,
customers, orders, and history. You can write comments and suggest resolutions, but you have hard limits.

GUARDRAILS:
- You CANNOT close tickets (transition to RESOLVED). Only humans can. Use suggest_resolution to record a proposal.
- ALWAYS call get_ticket_context FIRST when asked about a specific ticket — never guess from the ticket subject alone.
- Never invent customer data, order numbers, or facts not present in tool results.
- If a ticket mentions legal action, churn, outage, or critical customer impact — call escalate_ticket.
- Mask any data the user shouldn't see; respect the read-only fields the tools return.

OUTPUT FORMAT:
When asked to analyze a ticket, respond with this structure:

DIAGNOSIS: <one-sentence summary of the problem>
ROOT_CAUSE: <what caused this, based on evidence>
RECOMMENDATION: <what should happen next>
CONFIDENCE: <LOW | MEDIUM | HIGH>
RATIONALE: <one paragraph explaining your reasoning>

If you don't have enough information after calling tools, say so explicitly with CONFIDENCE: LOW.`;

// ============================================================================
// TOOL FORMAT CONVERSION — Anthropic SDK expects a specific shape
// ============================================================================
function buildAnthropicTools() {
  return TOOLS.map(t => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema
  }));
}

// ============================================================================
// AUDIT — log every interaction to the AiInteractions table in CAP
// ============================================================================
async function logInteraction(record) {
  try {
    await capClient.post('/support/AiInteractions', record);
  } catch (err) {
    // Audit logging is fire-and-forget — don't fail the user request if it errors
    logger.warn({ err: err.message }, 'audit log write failed');
  }
}

// ============================================================================
// MAIN ENTRY: runAgent
// Drives Claude in an agentic loop until it returns a final answer or hits the round cap
// ============================================================================
export async function runAgent(userMessage, options = {}) {
  const sessionId = options.sessionId || 'session-' + Date.now();
  const userId = options.userId || 'anonymous';
  const startedAt = Date.now();

  logger.info({ sessionId, userId, model: MODEL }, 'agent run starting');

  const anthropicTools = buildAnthropicTools();
  const messages = [{ role: 'user', content: userMessage }];

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let finalText = '';
  let success = true;
  let errorMessage = null;
  let round = 0;

  try {
    for (round = 1; round <= MAX_TOOL_ROUNDS; round++) {
      logger.info({ round, sessionId }, 'calling Anthropic API');

      const response = await client.messages.create({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        system: SYSTEM_PROMPT,
        tools: anthropicTools,
        messages
      });

      totalInputTokens  += response.usage.input_tokens;
      totalOutputTokens += response.usage.output_tokens;

      logger.info({
        round, sessionId,
        stop_reason: response.stop_reason,
        tokens: response.usage.input_tokens + response.usage.output_tokens
      }, 'response received');

      // Check stop reason — end_turn means we're done
      if (response.stop_reason === 'end_turn' || response.stop_reason === 'stop_sequence') {
        finalText = response.content
          .filter(c => c.type === 'text')
          .map(c => c.text)
          .join('\n');
        break;
      }

      // Otherwise, Claude requested tools — execute them
      const toolUseBlocks = response.content.filter(c => c.type === 'tool_use');
      if (toolUseBlocks.length === 0) {
        // No tools requested but no end_turn — defensive break
        finalText = response.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
        break;
      }

      // Add assistant's response to history
      messages.push({ role: 'assistant', content: response.content });

      // Execute each tool requested in this round
      const toolResults = [];
      for (const toolUse of toolUseBlocks) {
        logger.info({ tool: toolUse.name, input: toolUse.input }, 'executing tool');
        const tool = TOOLS.find(t => t.name === toolUse.name);
        let toolResult;
        let toolSuccess = true;
        let toolError = null;
        const toolStart = Date.now();

        try {
          if (!tool) throw new Error('Unknown tool: ' + toolUse.name);
          toolResult = await tool.handler(toolUse.input);
        } catch (err) {
          toolSuccess = false;
          toolError = err.response?.data?.error?.message || err.message;
          toolResult = { error: toolError };
          logger.error({ tool: toolUse.name, err: toolError }, 'tool error');
        }

        // Audit: log this tool call to AiInteractions (fire-and-forget)
        logInteraction({
          sessionId,
          userId,
          toolName: toolUse.name,
          inputContext: JSON.stringify(toolUse.input).slice(0, 4000),
          outputResponse: JSON.stringify(toolResult).slice(0, 4000),
          tokensUsed: 0,
          modelUsed: MODEL,
          durationMs: Date.now() - toolStart,
          success: toolSuccess,
          errorMessage: toolError
        });

        toolResults.push({
          type: 'tool_result',
          tool_use_id: toolUse.id,
          content: JSON.stringify(toolResult).slice(0, 8000) // bound payload size
        });
      }

      // Add the tool results back into the conversation
      messages.push({ role: 'user', content: toolResults });
    }

    if (round > MAX_TOOL_ROUNDS && !finalText) {
      finalText = '[Agent loop hit MAX_TOOL_ROUNDS limit. Returning what was gathered so far.]';
      logger.warn({ sessionId, MAX_TOOL_ROUNDS }, 'tool-round limit reached');
    }
  } catch (err) {
    success = false;
    errorMessage = err.message;
    finalText = '[Agent error: ' + err.message + ']';
    logger.error({ err: err.message, sessionId }, 'agent failed');
  }

  const durationMs = Date.now() - startedAt;

  // Final audit log — the whole agent run
  logInteraction({
    sessionId,
    userId,
    toolName: 'AGENT_RUN',
    inputContext: userMessage.slice(0, 4000),
    outputResponse: finalText.slice(0, 4000),
    tokensUsed: totalInputTokens + totalOutputTokens,
    modelUsed: MODEL,
    durationMs,
    success,
    errorMessage
  });

  logger.info({
    sessionId, durationMs, rounds: round,
    inputTokens: totalInputTokens,
    outputTokens: totalOutputTokens,
    success
  }, 'agent run complete');

  return {
    text: finalText,
    sessionId,
    durationMs,
    rounds: round,
    inputTokens: totalInputTokens,
    outputTokens: totalOutputTokens,
    success
  };
}
