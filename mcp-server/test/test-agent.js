// CRITICAL: dotenv/config side-effect import must run BEFORE other imports
// that depend on environment variables (like the orchestrator instantiating
// the Anthropic client).
import 'dotenv/config';

import { runAgent } from '../ai-orchestrator.js';

const ticketId = process.argv[2];
const prompt = process.argv[3] || `Please analyze ticket ${ticketId} and suggest next steps.`;

if (!ticketId) {
  console.error('Usage: node test/test-agent.js <ticket-uuid> [prompt]');
  console.error('Example: node test/test-agent.js caebf681-2992-442b-a358-ab4d818933e8');
  process.exit(1);
}

console.log('=== Agent test ===');
console.log('Prompt:', prompt);
console.log('---');

const result = await runAgent(prompt, { userId: 'test-user', sessionId: 'test-' + Date.now() });

console.log('\n=== FINAL RESPONSE ===\n');
console.log(result.text);
console.log('\n=== METRICS ===');
console.log('Rounds:', result.rounds);
console.log('Duration:', result.durationMs + 'ms');
console.log('Input tokens:', result.inputTokens);
console.log('Output tokens:', result.outputTokens);
console.log('Total tokens:', result.inputTokens + result.outputTokens);
console.log('Estimated cost: $' + ((result.inputTokens * 15 + result.outputTokens * 75) / 1_000_000).toFixed(4));
console.log('Session ID:', result.sessionId);
