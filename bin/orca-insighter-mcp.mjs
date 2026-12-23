#!/usr/bin/env node
/**
 * Stdio MCP server entrypoint for Orca Insighter.
 * Strictly writes ONLY JSON-RPC frames to stdout.
 */
import './_ts-loader.mjs'

const { InsighterService } = await import('../src/cli/runtime.ts')
const { startStdioMcpServer } = await import('../src/mcp/server.ts')

const service = new InsighterService()
startStdioMcpServer(service)
