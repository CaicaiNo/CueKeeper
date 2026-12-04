import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultAgentConfigPath, defaultFlowsDir, readAgentConfig } from './agent/config.js';
import { stopAgentFromLock } from './agent/lock.js';
import { enrollAgent } from './agent/runtime.js';

export interface AgentStartRequest {
  server?: string;
  enrollmentToken?: string;
  name?: string;
  flowsDir?: string;
  allowShell?: boolean;
  autoUpdate?: boolean;
}

export interface AgentView {
  configured: boolean;
  running: boolean;
  server?: string;
  clientId?: string;
  name?: string;
  lastSyncAt?: string;
  version?: string;
  allowShell?: boolean;
  autoUpdate?: boolean;
  flowsDir?: string;
  output?: string[];
  error?: string;
}

/**
 * The workbench-owned `cuekeeper agent start` child. The enrollment token is
 * exchanged once through the loopback API and written only to agent.json.
 */
export class WorkbenchAgent {
  private child?: ChildProcess;
  private output: string[] = [];
  private error?: string;
  private readonly configPath: string;
  /** Set once the workbench server is listening; the agent mirrors this origin. */
  workbenchUrl?: string;

  constructor(private readonly options: {
    configPath?: string;
    cliPath?: string;
    home?: string;
  } = {}) {
    this.configPath = options.configPath ?? defaultAgentConfigPath(options.home);
  }

  async status(): Promise<AgentView> {
    const config = await readAgentConfig(this.configPath).catch(() => undefined);
    return {
      configured: config !== undefined,
      running: this.child !== undefined,
      ...(config === undefined ? {} : {
        server: config.server, clientId: config.clientId, name: config.name,
        lastSyncAt: config.lastSyncAt, flowsDir: config.flowsDir ?? defaultFlowsDir(this.options.home),
      }),
      ...(this.output.length ? { output: [...this.output] } : {}),
      ...(this.error === undefined ? {} : { error: this.error }),
    };
  }

  async start(request: AgentStartRequest): Promise<AgentView> {
    if (this.child) return this.status();
    let config = await readAgentConfig(this.configPath).catch(() => undefined);
    if (request.enrollmentToken !== undefined) {
      if (!request.server || !request.enrollmentToken || !request.name) {
        throw new Error('Server URL, enrollment token and name are required for the first connection');
      }
      config = await enrollAgent({
        server: request.server, enrollmentToken: request.enrollmentToken,
        name: request.name, configPath: this.configPath, flowsDir: request.flowsDir,
      });
    }
    if (!config) throw new Error('No agent configuration; enroll this client first');
    const flowsDir = request.flowsDir ?? config.flowsDir ?? defaultFlowsDir(this.options.home);
    // A previous app session can leave an orphaned agent behind. Stop only the
    // process named by this config's lock before starting its replacement.
    await stopAgentFromLock(this.configPath, 3_000);
    const cliPath = this.options.cliPath ?? fileURLToPath(new URL('./cli.js', import.meta.url));
    const args = ['agent', 'start', '--config', this.configPath, '--flows', flowsDir,
      request.allowShell === false ? '--no-allow-shell' : '--allow-shell'];
    if (request.autoUpdate !== false) args.push('--auto-update');
    if (this.workbenchUrl) args.push('--workbench', this.workbenchUrl);
    this.output = [];
    this.error = undefined;
    const child = spawn(process.execPath, [cliPath, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'], env: process.env,
    });
    this.child = child;
    const append = (text: string) => {
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        this.output.push(line.slice(0, 500));
        if (this.output.length > 40) this.output.shift();
      }
    };
    child.stdout?.on('data', chunk => append(String(chunk)));
    child.stderr?.on('data', chunk => append(String(chunk)));
    child.once('error', error => {
      this.error = error.message;
      this.child = undefined;
    });
    child.once('close', code => {
      if (code !== 0 && this.error === undefined) this.error = `Agent exited ${code}`;
      this.child = undefined;
    });
    return this.status();
  }

  stop(): AgentView {
    if (this.child) {
      this.child.kill('SIGTERM');
      this.child = undefined;
    }
    return { configured: true, running: false };
  }
}
