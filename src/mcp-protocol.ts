import { MCP_TOOLS } from './mcp-tools.js';
import { buildInfo } from './version.js';

// JSON-RPC and tool framing for the stdio bridge. The bridge is the only
// process an external client starts; the CueKeeper app keeps owning the TCC
// grant and executes every desktop read behind its authenticated local socket.

export const supportedProtocolVersions = [
  '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07',
] as const;

export interface McpCallTool {
  (name: string, args: unknown): Promise<unknown>;
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected a JSON object');
  }
  return value as Record<string, unknown>;
}

function requestId(message: Record<string, unknown>): string | number | null {
  const id = message.id;
  if (typeof id === 'string' || typeof id === 'number' || id === null) return id;
  return null;
}

function response(id: string | number | null, result: unknown) {
  return { jsonrpc: '2.0', id, result };
}

function errorResponse(id: string | number | null, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function textResult(value: unknown, isError = false) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return {
    content: [{ type: 'text', text: text ?? 'null' }],
    ...(isError ? { isError: true } : {}),
  };
}

export function mcpServerInfo() {
  const info = buildInfo();
  return { name: 'cuekeeper', version: info.version };
}

function initializeResult(params: Record<string, unknown>) {
  const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined;
  const protocolVersion = requested && (supportedProtocolVersions as readonly string[]).includes(requested)
    ? requested
    : supportedProtocolVersions[0];
  return {
    protocolVersion,
    capabilities: { tools: { listChanged: false } },
    serverInfo: mcpServerInfo(),
    instructions:
      'CueKeeper authors and replays local macOS workflows. Start with cuekeeper_guide, discover live windows with ' +
      'cuekeeper_list_windows and cuekeeper_inspect_window, then create and validate a flow. Live replay is not ' +
      'available through this server; ask the user before running anything.',
  };
}

/**
 * Handle one JSON-RPC message. Notifications (no id) return undefined.
 * A tool error is a successful JSON-RPC call with `isError: true`, matching MCP.
 */
export async function handleMcpMessage(
  input: unknown,
  callTool: McpCallTool,
): Promise<Record<string, unknown> | undefined> {
  let message: Record<string, unknown>;
  try {
    message = object(input);
  } catch {
    return errorResponse(null, -32600, 'Invalid Request');
  }
  if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return errorResponse(requestId(message), -32600, 'Invalid Request');
  }
  const notification = !('id' in message);
  const id = requestId(message);
  let params: Record<string, unknown>;
  try {
    params = message.params === undefined ? {} : object(message.params);
  } catch {
    return notification ? undefined : errorResponse(id, -32602, 'Invalid params');
  }
  try {
    switch (message.method) {
      case 'notifications/initialized':
      case 'notifications/cancelled':
      case 'notifications/roots/list_changed':
        return undefined;
      case 'initialize':
        return response(id, initializeResult(params));
      case 'ping':
        return response(id, {});
      case 'tools/list':
        return response(id, { tools: MCP_TOOLS });
      case 'tools/call': {
        if (typeof params.name !== 'string' || !params.name) {
          return response(id, textResult('tools/call needs a tool name', true));
        }
        const args = params.arguments === undefined ? {} : params.arguments;
        try {
          return response(id, textResult(await callTool(params.name, args)));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const code = (error as { code?: unknown })?.code;
          return response(id, textResult(`${typeof code === 'string' ? `${code}: ` : ''}${message}`, true));
        }
      }
      case 'resources/list':
        return response(id, { resources: [] });
      case 'resources/templates/list':
        return response(id, { resourceTemplates: [] });
      case 'prompts/list':
        return response(id, { prompts: [] });
      case 'logging/setLevel':
        return response(id, {});
      case 'shutdown':
        return response(id, null);
      default:
        if (notification) return undefined;
        return errorResponse(id, -32601, `Method not found: ${message.method}`);
    }
  } catch (error) {
    if (notification) return undefined;
    return errorResponse(id, -32603, error instanceof Error ? error.message : 'Internal error');
  }
}
