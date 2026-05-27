#!/usr/bin/env node
/**
 * MCP Server for sap-cap-mcp-claude
 *
 * Exposes our 9 tools (defined in tools.js) over the Model Context Protocol
 * via stdio JSON-RPC. Designed to be launched by Claude Desktop as a subprocess.
 *
 * To configure Claude Desktop to use this server, add to its config:
 *   {
 *     "mcpServers": {
 *       "sap-support": {
 *         "command": "node",
 *         "args": ["/path/to/mcp-server/server.js"]
 *       }
 *     }
 *   }
 *
 * IMPORTANT: This process must NEVER write to stdout except for valid JSON-RPC
 * messages. All logs MUST go to stderr (handled by logger.js).
 */

import 'dotenv/config';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema
} from '@modelcontextprotocol/sdk/types.js';

import { TOOLS } from './tools.js';
import { logger } from './logger.js';

const SERVER_NAME = 'sap-cap-mcp-claude';
const SERVER_VERSION = '1.0.0';

const server = new Server(
  { name: SERVER_NAME, version: SERVER_VERSION },
  { capabilities: { tools: {} } }
);

// tools/list
server.setRequestHandler(ListToolsRequestSchema, async () => {
  logger.info({ count: TOOLS.length }, 'tools/list requested');
  return {
    tools: TOOLS.map(t => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema
    }))
  };
});

// tools/call
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  logger.info({ tool: name, args }, 'tools/call requested');

  const tool = TOOLS.find(t => t.name === name);
  if (!tool) {
    logger.error({ tool: name }, 'unknown tool requested');
    return {
      content: [{ type: 'text', text: `Error: unknown tool "${name}"` }],
      isError: true
    };
  }

  try {
    const result = await tool.handler(args || {});
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
    };
  } catch (err) {
    const errMsg = err.response?.data?.error?.message || err.message;
    logger.error({ tool: name, err: errMsg }, 'tool execution failed');
    return {
      content: [{ type: 'text', text: `Error executing ${name}: ${errMsg}` }],
      isError: true
    };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info({
    name: SERVER_NAME,
    version: SERVER_VERSION,
    tools: TOOLS.length,
    capBaseUrl: process.env.CAP_BASE_URL || 'http://localhost:4004'
  }, 'MCP server started, listening on stdio');
}

main().catch(err => {
  logger.error({ err: err.message, stack: err.stack }, 'fatal error');
  process.exit(1);
});