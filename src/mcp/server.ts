import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerHulyTools, type HulyToolOptions } from './tools.js';
import { VERSION } from '../version.js';

const INSTRUCTIONS = [
    'Tools manage tasks, projects, teams, labels, comments, documents, and',
    'milestones in a Huly workspace. Every tool returns a JSON envelope:',
    '{ "status": "ok", ... } on success or { "status": "error", "error": "...",',
    '"code": "...", "retryable": bool } on failure; repeat a call only when',
    'retryable is true.',
    'Identifiers like DELTA-123 are task identifiers; projects, assignees, and',
    'statuses can be referenced by name or id. huly_delete_task and',
    'huly_delete_comment are irreversible and require confirm=true.',
].join(' ');

/**
 * Build a fully-configured Huly MCP server. A fresh instance is created per
 * stdio process and per stateless HTTP request.
 */
export function createHulyMcpServer(options: HulyToolOptions = {}): McpServer {
    const server = new McpServer(
        { name: 'huly-mcp', version: VERSION },
        { instructions: INSTRUCTIONS },
    );
    registerHulyTools(server, options);
    return server;
}
