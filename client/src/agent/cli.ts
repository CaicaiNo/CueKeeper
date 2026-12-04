import { parseArgs } from 'node:util';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AgentRuntime, enrollAgent, readStatus } from './runtime.js';
import { acquireAgentLock } from './lock.js';
import { defaultAgentConfigPath, defaultFlowsDir, normalizeServer, publicAgentConfig, readAgentConfig } from './config.js';

export interface AgentCliContext {
  signal: AbortSignal;
  home?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

function write(context: AgentCliContext, text: string) {
  (context.stdout ?? (value => process.stdout.write(value)))(text);
}

function fail(message: string): never {
  throw new Error(message);
}

function configPath(values: Record<string, unknown>, home: string) {
  return typeof values.config === 'string' ? values.config : join(home, '.cuekeeper', 'agent.json');
}

function human(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export async function runAgentCli(args: string[], context: AgentCliContext): Promise<void> {
  const home = context.home ?? homedir();
  const [subcommand, ...rest] = args;
  if (!subcommand || subcommand === 'help' || subcommand === '--help') {
    write(context, [
      ' Usage: cuekeeper agent enroll --server <url> --token <enrollment-token> --name <name>',
      '        cuekeeper agent start [--config <path>] [--allow-shell|--no-allow-shell] [--flows <dir>] [--auto-update] [--workbench <url>]',
      '        cuekeeper agent status [--config <path>]',
      '        cuekeeper agent update [--config <path>]',
      '',
    ].join('\n'));
    return;
  }

  if (subcommand === 'enroll') {
    const { values } = parseArgs({
      args: rest,
      options: {
        server: { type: 'string' }, token: { type: 'string' }, name: { type: 'string' },
        flows: { type: 'string' }, config: { type: 'string' },
      },
    });
    const server = typeof values.server === 'string' ? normalizeServer(values.server) : fail('--server is required');
    const token = typeof values.token === 'string' ? values.token : fail('--token is required');
    const name = typeof values.name === 'string' && values.name.trim() ? values.name.trim() : fail('--name is required');
    const path = configPath(values, home);
    const config = await enrollAgent({
      server, enrollmentToken: token, name, configPath: path,
      ...(typeof values.flows === 'string' ? { flowsDir: values.flows } : {}),
    });
    write(context, human({ ...publicAgentConfig(config), configPath: path }));
    return;
  }

  if (subcommand === 'start') {
    const { values } = parseArgs({
      args: rest,
      options: {
        config: { type: 'string' }, 'allow-shell': { type: 'boolean' }, 'no-allow-shell': { type: 'boolean' },
        flows: { type: 'string' }, 'auto-update': { type: 'boolean' }, workbench: { type: 'string' },
      },
    });
    const path = configPath(values, home);
    const config = await readAgentConfig(path);
    if (!config) fail('No agent configuration; run cuekeeper agent enroll first');
    const lock = await acquireAgentLock(path);
    try {
      const runtime = new AgentRuntime({
        config, configPath: path,
        allowShell: values['allow-shell'] === true && values['no-allow-shell'] !== true,
        flowsDir: typeof values.flows === 'string' ? values.flows : config.flowsDir ?? defaultFlowsDir(home),
        autoUpdate: values['auto-update'] === true,
        ...(typeof values.workbench === 'string' ? { workbenchUrl: values.workbench } : {}),
        log: (level, message) => (context.stderr ?? (value => process.stderr.write(value)))(`${level}: ${message}\n`),
      });
      write(context, `agent ${config.clientId} connecting to ${config.server}\n`);
      await runtime.start(context.signal);
    } finally {
      await lock.release();
    }
    return;
  }

  if (subcommand === 'status') {
    const { values } = parseArgs({ args: rest, options: { config: { type: 'string' } } });
    const path = configPath(values, home);
    const config = await readAgentConfig(path);
    if (!config) {
      write(context, human({ configured: false, configPath: path }));
      return;
    }
    const status = await readStatus(path, home);
    write(context, human({ configured: true, ...publicAgentConfig(config), ...(status ?? {}) }));
    return;
  }

  if (subcommand === 'update') {
    const { values } = parseArgs({ args: rest, options: { config: { type: 'string' } } });
    const path = configPath(values, home);
    const config = await readAgentConfig(path);
    if (!config) fail('No agent configuration; run cuekeeper agent enroll first');
    const runtime = new AgentRuntime({
      config, configPath: path, allowShell: false,
      log: (level, message) => (context.stderr ?? (value => process.stderr.write(value)))(`${level}: ${message}\n`),
    });
    const result = await runtime.checkUpdate(true, context.signal);
    write(context, human({
      available: result.manifest.available,
      currentVersion: result.manifest.currentVersion,
      ...(result.manifest.latest === undefined ? {} : { latest: result.manifest.latest }),
      ...(result.downloaded === undefined ? {} : { downloaded: result.downloaded }),
    }));
    return;
  }

  throw new Error(`Unknown agent command: ${subcommand}`);
}

export { defaultAgentConfigPath };
