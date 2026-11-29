import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { handleMcpMessage } from './mcp-protocol.js';

// The stdio bridge is what an external MCP client launches. It never reads the
// accessibility tree itself: every tool call is forwarded to the running
// CueKeeper app, so the app that owns the Accessibility/Input Monitoring grant
// remains the process performing desktop work.

interface McpConfig {
  version: 1;
  url: string;
  token: string;
}

function configPath() {
  return process.env.CUEKEEPER_MCP_CONFIG?.trim() || join(homedir(), '.cuekeeper', 'mcp.json');
}

async function readConfig(): Promise<McpConfig | undefined> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(configPath(), 'utf8'));
  } catch {
    return undefined;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const config = raw as Record<string, unknown>;
  if (config.version !== 1 || typeof config.url !== 'string' || typeof config.token !== 'string' ||
      !config.token || !/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(config.url)) {
    return undefined;
  }
  return { version: 1, url: config.url, token: config.token };
}

function startApp() {
  // LaunchServices starts the same CueKeeper bundle the user granted. Opening
  // by bundle id avoids guessing an installation path.
  const child = spawn('/usr/bin/open', ['-b', 'com.cuekeeper.app'], {
    detached: true, stdio: 'ignore',
  });
  child.unref();
}

async function waitForConfig(): Promise<McpConfig> {
  const existing = await readConfig();
  if (existing) return existing;
  startApp();
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    await sleep(250);
    const config = await readConfig();
    if (config) return config;
  }
  throw new Error(
    'CueKeeper is not running and did not publish an MCP endpoint. Open CueKeeper.app once, ' +
    'or start the workbench with `cuekeeper workbench --mcp`.',
  );
}

async function postTool(config: McpConfig, name: string, args: unknown): Promise<unknown> {
  const response = await fetch(config.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-cuekeeper-mcp': config.token,
    },
    body: JSON.stringify({ tool: name, args }),
    signal: AbortSignal.timeout(120_000),
  });
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(`CueKeeper returned HTTP ${response.status} without a JSON body`);
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('CueKeeper returned an invalid MCP response');
  }
  const result = body as Record<string, unknown>;
  if (result.ok !== true) {
    const error = result.error !== null && typeof result.error === 'object' && !Array.isArray(result.error)
      ? result.error as Record<string, unknown> : {};
    const code = typeof error.code === 'string' ? `${error.code}: ` : '';
    const message = typeof error.message === 'string' ? error.message : 'CueKeeper tool failed';
    throw new Error(`${code}${message}`);
  }
  return result.result;
}

async function restartConfig(previous: McpConfig): Promise<McpConfig> {
  startApp();
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    await sleep(250);
    const config = await readConfig();
    if (config && (config.url !== previous.url || config.token !== previous.token)) return config;
  }
  return (await readConfig()) ?? previous;
}

async function callTool(name: string, args: unknown): Promise<unknown> {
  let config = await waitForConfig();
  try {
    return await postTool(config, name, args);
  } catch (error) {
    // A stale config after an app restart is recoverable: start the app, wait
    // for a new token, then retry the same authoring call. create_flow uses a
    // fresh directory suffix, so a retry cannot overwrite an earlier result.
    if (!(error instanceof TypeError) && !(error instanceof DOMException)) throw error;
    config = await restartConfig(config);
    return postTool(config, name, args);
  }
}

function write(message: unknown) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function handle(input: unknown) {
  if (Array.isArray(input)) {
    const answers = (await Promise.all(input.map(item => handleMcpMessage(item, callTool))))
      .filter((item): item is Record<string, unknown> => item !== undefined);
    if (answers.length) write(answers);
    return;
  }
  const answer = await handleMcpMessage(input, callTool);
  if (answer) write(answer);
}

/** Run the newline-delimited JSON-RPC loop until the client closes stdin. */
export async function runMcpBridge(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    try {
      await handle(JSON.parse(line));
    } catch (error) {
      write({
        jsonrpc: '2.0', id: null,
        error: { code: -32700, message: `Parse error: ${error instanceof Error ? error.message : String(error)}` },
      });
    }
  }
}

/** Used by diagnostics only; does not expose the token. */
export async function mcpRuntimeStatus() {
  try {
    const info = await stat(configPath());
    return { configured: true, configPath: configPath(), mode: info.mode & 0o777 };
  } catch {
    return { configured: false, configPath: configPath() };
  }
}
