import dotenv from 'dotenv';
dotenv.config();

import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const model = process.env.CLAUDE_MODEL || 'claude-opus-4-7';

console.log('Testing API key with model:', model);

try {
  const response = await client.messages.create({
    model,
    max_tokens: 30,
    messages: [{ role: 'user', content: 'Reply with exactly: API key works' }]
  });

  console.log('SUCCESS');
  console.log('  Response text:', response.content[0].text);
  console.log('  Tokens used  :', response.usage.input_tokens + response.usage.output_tokens);
  console.log('  Model returned:', response.model);
  console.log('  Stop reason  :', response.stop_reason);
} catch (err) {
  console.error('FAILED');
  console.error('  Status :', err.status);
  console.error('  Message:', err.message);
  if (err.status === 401) console.error('  Hint   : invalid key — re-check .env');
  if (err.status === 404) console.error('  Hint   : model not found — try claude-sonnet-4-6 in .env');
  if (err.status === 429) console.error('  Hint   : credits not loaded yet — wait a few minutes after payment');
  process.exit(1);
}
