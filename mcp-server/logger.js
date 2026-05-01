import winston from 'winston';

const level = process.env.LOG_LEVEL || 'info';

export const logger = winston.createLogger({
  level,
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.json()
  ),
  transports: [
    // CRITICAL: All logs go to STDERR.
    // STDOUT is reserved for MCP JSON-RPC protocol messages.
    new winston.transports.Console({
      stderrLevels: ['error', 'warn', 'info', 'debug', 'verbose'],
      consoleWarnLevels: []
    })
  ]
});
