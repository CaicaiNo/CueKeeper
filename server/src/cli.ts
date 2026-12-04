#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { startServer } from './server.js';
import { hashToken, loadServerConfig, parseServerHost, ServerConfigError } from './server-config.js';

const usage = `Usage:
  cuekeeper-server serve --config <server.json> --data <dir> [--host <host>] [--port <port>] [--json]
  cuekeeper-server hash-token            (read a token from stdin and print its SHA-256)
  cuekeeper-server --version`;

interface Options {
  command: 'serve' | 'hash-token' | 'version' | 'help';
  config?: string;
  data?: string;
  host?: string;
  port?: number;
  json: boolean;
}

function fail(message: string, json: boolean): never {
  if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: { code: 'SERVER_CONFIG', message } })}\n`);
  else process.stderr.write(`cuekeeper-server: ${message}\n`);
  process.exit(2);
}

function parse(argv: string[]): Options {
  const options: Options = { command: 'help', json: false };
  if (argv.length === 0) return options;
  if (argv[0] === '--version' || argv[0] === '-v') return { command: 'version', json: false };
  if (argv[0] === '--help' || argv[0] === '-h') return options;
  if (argv[0] === 'hash-token') return { command: 'hash-token', json: false };
  if (argv[0] !== 'serve') fail(`unknown command ${argv[0]}`, false);
  options.command = 'serve';
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined) fail(`${arg} needs a value`, options.json);
      return next;
    };
    switch (arg) {
      case '--config': options.config = value(); break;
      case '--data': options.data = value(); break;
      case '--host': options.host = value(); break;
      case '--port': {
        const text = value();
        if (!/^\d+$/.test(text)) fail('--port must be a decimal integer', options.json);
        options.port = Number(text);
        break;
      }
      case '--json': options.json = true; break;
      case '--help': options.command = 'help'; break;
      default: fail(`unknown option ${arg}`, options.json);
    }
  }
  return options;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

async function main() {
  const options = parse(process.argv.slice(2));
  if (options.command === 'help') {
    process.stdout.write(`${usage}\n`);
    return;
  }
  if (options.command === 'version') {
    try {
      const manifest = JSON.parse(
        readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
      ) as { version?: string };
      process.stdout.write(`cuekeeper-server ${manifest.version ?? '0.1.0'}\n`);
    } catch {
      process.stdout.write('cuekeeper-server 0.1.0\n');
    }
    return;
  }
  if (options.command === 'hash-token') {
    const token = await readStdin();
    if (!token) fail('a token is required on stdin', false);
    process.stdout.write(`${hashToken(token)}\n`);
    return;
  }
  if (!options.config) fail('serve requires --config', options.json);
  if (!options.data) fail('serve requires --data', options.json);
  let config;
  try {
    config = await loadServerConfig(options.config);
    if (options.host !== undefined) config.host = parseServerHost(options.host);
    if (options.port !== undefined) {
      if (options.port < 1 || options.port > 65535) fail('--port must be from 1 to 65535', options.json);
      config.port = options.port;
    }
  } catch (error) {
    fail(error instanceof ServerConfigError ? error.message : String(error), options.json);
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const server = await startServer({ config, dataDir: options.data, signal: controller.signal });
  const admin = `${server.url}/admin/`;
  if (options.json) {
    process.stdout.write(`${JSON.stringify({
      ok: true, data: { url: server.url, admin, data: options.data },
    })}\n`);
  } else {
    process.stdout.write(`Cuekeeper server listening on ${server.url}\nAdmin ${admin}\nData ${options.data}\n`);
  }
  await server.closed;
}

main().catch(error => {
  process.stderr.write(`cuekeeper-server: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
