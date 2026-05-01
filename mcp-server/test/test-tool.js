import dotenv from 'dotenv';
dotenv.config();

import { TOOLS, getTool } from '../tools.js';

const toolName = process.argv[2];
const inputJson = process.argv[3];

if (!toolName) {
  console.log('Available tools:\n');
  for (const t of TOOLS) {
    console.log('  - ' + t.name + ': ' + t.description.slice(0, 80) + '...');
  }
  console.log('\nUsage: node test/test-tool.js <tool-name> <json-input>');
  console.log('Example: node test/test-tool.js get_analytics \'{}\'');
  console.log('Example: node test/test-tool.js search_tickets \'{"status":"OPEN"}\'');
  console.log('Example: node test/test-tool.js get_ticket_context \'{"ticketId":"caebf681-2992-442b-a358-ab4d818933e8"}\'');
  process.exit(0);
}

const tool = getTool(toolName);
if (!tool) {
  console.error('Tool not found: ' + toolName);
  process.exit(1);
}

let input = {};
if (inputJson) {
  try {
    input = JSON.parse(inputJson);
  } catch (err) {
    console.error('Invalid JSON input: ' + err.message);
    process.exit(1);
  }
}

console.log('=== Tool: ' + tool.name + ' ===');
console.log('Input: ' + JSON.stringify(input));
console.log('');

(async () => {
  try {
    const result = await tool.handler(input);
    console.log('=== RESULT ===');
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error('=== ERROR ===');
    console.error(err.response?.data || err.message);
    if (err.errors) console.error('Validation errors:', err.errors);
    process.exit(1);
  }
})();
