#!/usr/bin/env node
// Read-only Web AX coverage sampler.
//
// The locator plan keeps AX as the first source of element identity. Before
// adding a second DOM/CDP element model, this script records what a browser
// window exposes: webarea boundaries, names, identifiers, interactive roles,
// and the controls that are visible only as pixels (canvas, unnamed clickable
// containers, nested frames).
//
// Usage:
//   node scripts/web-ax-sample.mjs --app com.apple.Safari
//   node scripts/web-ax-sample.mjs --window-id w-123 --json
//
// The script needs the rebuilt capture driver (npm run build:recorder) and
// macOS Accessibility permission for the process that runs it. It only reads.
// The installed CueKeeper app already holds that permission; a bare terminal
// usually does not, so run the sampler from the app or grant Accessibility.

import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseSnapshot } from '../dist/locator.js';
import { analyzeWebAx } from '../dist/web-ax.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const driverPath = join(root, 'dist', 'cuekeeper-capture');

const args = process.argv.slice(2);
const flag = name => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const json = args.includes('--json');
const app = flag('--app');
const windowId = flag('--window-id');
const timeoutMs = Number(flag('--timeout-ms') ?? 8000);

if (args.includes('--help') || args.includes('-h')) {
  console.log('usage: node scripts/web-ax-sample.mjs [--app <bundle-id> | --window-id <w-id>] [--json]');
  process.exit(0);
}

class Driver {
  constructor(path) {
    this.child = spawn(path, ['--driver'], { stdio: ['pipe', 'pipe', 'inherit'] });
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', chunk => {
      this.buffer += chunk;
      for (;;) {
        const newline = this.buffer.indexOf('\n');
        if (newline < 0) break;
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        const waiter = this.pending.get(message.id);
        if (!waiter) continue;
        this.pending.delete(message.id);
        if (message.ok === true) waiter.resolve(message.data);
        else waiter.reject(new Error(`${message.error?.code ?? 'DRIVER'}: ${message.error?.message ?? 'driver call failed'}`));
      }
    });
    this.child.on('exit', code => {
      for (const waiter of this.pending.values()) {
        waiter.reject(new Error(`driver exited with ${code}`));
      }
      this.pending.clear();
    });
  }

  request(command, requestArgs = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`driver ${command} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      this.child.stdin.write(`${JSON.stringify({ id, command, args: requestArgs })}\n`);
    });
  }

  close() {
    this.child.stdin.end();
    this.child.kill();
  }
}

async function main() {
  try {
    await readFile(driverPath);
  } catch {
    throw new Error(`driver not found at ${driverPath}; run npm run build:recorder first`);
  }
  const driver = new Driver(driverPath);
  try {
    await driver.request('version');
    const inventory = await driver.request('list-windows', { timeoutMs });
    const windows = inventory.windows ?? [];
    const chosen = windowId
      ? windows.find(window => window.id === windowId)
      : app
        ? windows.find(window => window.app === app && window.is_focused === true) ??
          windows.find(window => window.app === app && window.minimized !== true)
        : windows.find(window => window.is_focused === true);
    if (!chosen) {
      throw new Error(windowId
        ? `no window ${windowId}`
        : `no window for ${app ?? 'the focused app'}`);
    }
    const raw = await driver.request('snapshot', { windowId: chosen.id, timeoutMs });
    const snapshot = parseSnapshot(raw, { app: '', window: chosen.title });
    const coverage = analyzeWebAx(snapshot.tree);
    const result = {
      window: {
        id: chosen.id,
        title: chosen.title,
        app: chosen.app ?? null,
        appName: chosen.appName ?? null,
        pid: chosen.pid ?? null,
      },
      sampledAt: new Date().toISOString(),
      ...coverage,
    };
    if (json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`window ${result.window.id} "${result.window.title}" (${result.window.app ?? result.window.appName ?? 'unknown'})`);
    console.log(`webareas ${coverage.webareaCount}; web nodes ${coverage.webNodes}; ` +
      `interactive ${coverage.webInteractiveNodes}; unnamed ${coverage.unnamedWebInteractiveCount}`);
    console.log(`gaps ${coverage.gaps.join(', ') || 'none'}`);
    for (const area of coverage.webareas) {
      console.log(`\nwebarea ${area.webarea.label || area.webarea.identifier || '(unnamed)'}`);
      console.log(`  nodes ${area.descendantNodes}; named ratio ${area.namedRatio}; identified ratio ${area.identifierRatio}`);
      console.log(`  interactive ${area.interactiveNodes}; named/interactive ${area.namedInteractiveRatio}; unnamed ${area.unnamedInteractiveCount}`);
      console.log(`  text fields ${area.textFields} (secure ${area.secureFields}); canvas ${area.canvasNodes}; ` +
        `images ${area.imageNodes} (unnamed ${area.unnamedImages}); nested webareas ${area.nestedWebareas}`);
      for (const control of area.unnamedInteractive) {
        console.log(`  unnamed ${control.role}${control.ref ? ` ${control.ref}` : ''}` +
          `${control.bounds ? ` @ ${control.bounds.x},${control.bounds.y} ${control.bounds.width}x${control.bounds.height}` : ''}`);
      }
    }
  } finally {
    driver.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exit(1);
});
