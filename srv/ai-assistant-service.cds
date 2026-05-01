using { com.acme.support as db } from '../db/schema';

@path: '/ai'
service AiAssistantService {

  /**
   * Deep analysis of a ticket. Claude reads ticket context + customer history,
   * may call multiple MCP tools, and returns a structured analysis with
   * DIAGNOSIS / ROOT_CAUSE / RECOMMENDATION / CONFIDENCE.
   */
  action analyzeTicket(ticketID : UUID) returns AiResponse;

  /**
   * Quick triage: Claude classifies category, priority, and recommends
   * whether to escalate. Returns structured fields the UI can act on.
   */
  action triageTicket(ticketID : UUID) returns TriageResponse;

  /**
   * Free-form chat with the AI assistant. The AI may call any of the 9 tools.
   * Useful for follow-up questions on a ticket, custom analysis requests, etc.
   */
  action chat(
    message  : String,
    ticketID : UUID  // optional — if provided, gives the AI ticket context
  ) returns AiResponse;

  // ============================================================================
  // RETURN TYPES
  // ============================================================================
  type AiResponse {
    text         : LargeString;       // The analysis / response text
    sessionId    : String;            // For traceability
    durationMs   : Integer;
    rounds       : Integer;           // How many tool-use rounds happened
    inputTokens  : Integer;
    outputTokens : Integer;
    success      : Boolean;
  }

  type TriageResponse {
    category    : String;             // e.g. "BILLING", "DELIVERY"
    priority    : String;             // "LOW" | "MEDIUM" | "HIGH" | "CRITICAL"
    shouldEscalate : Boolean;
    rationale   : LargeString;
    sessionId   : String;
  }
}
