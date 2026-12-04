import { createHash } from 'node:crypto';
import { zipSync, strToU8 } from 'fflate';
import { reportCheck } from '@cuekeeper/shared/contracts';
import type { Flow, Report } from '@cuekeeper/shared/contracts';
import { hashFlow, plan } from '@cuekeeper/shared/flow';
import { flowHasShellDefinitions } from './shell.js';
import { decorateAsset } from './assets.js';
import type { PackAsset, RawAsset } from './assets.js';
import { renderViewer } from './viewer.js';

export interface PackOptions {
  /** Files to publish under assets/. Paths are relative to the asset root. */
  assets?: RawAsset[];
}

function json(value: unknown) {
  return strToU8(JSON.stringify(value, null, 2) + '\n');
}

function normalizePath(path: string, original: string) {
  let value = path.replace(/\\/g, '/').replace(/^\.\//, '');
  if (value.startsWith('assets/')) value = value.slice('assets/'.length);
  if (!value || value.startsWith('/') || value.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`Invalid asset path: ${original}`);
  }
  return value;
}

/**
 * Assets follow `assets/<step-id>/<name>` so a failure is visible next to the
 * step it belongs to. Files that do not start with a step id stay global.
 */
function attachAssets(raw: RawAsset[], entries: Report['entries']): PackAsset[] {
  const ids = [...new Set(entries.map(entry => entry.id))].sort((left, right) => right.length - left.length);
  const attached: PackAsset[] = [];
  const seen = new Set<string>();
  for (const asset of [...raw].sort((left, right) => left.path.localeCompare(right.path))) {
    const path = normalizePath(asset.path, asset.path);
    let entryId: string | undefined;
    let relative = path;
    for (const id of ids) {
      if (path.startsWith(`${id}/`)) {
        entryId = id;
        relative = path.slice(id.length + 1);
        break;
      }
    }
    if (!relative) throw new Error(`Invalid asset path: ${asset.path}`);
    const destination = entryId ? `${entryId}/${relative}` : relative;
    if (seen.has(destination)) throw new Error(`Duplicate asset path: ${destination}`);
    seen.add(destination);
    attached.push(decorateAsset(asset, entryId, destination));
  }
  return attached;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Clipboard text lives in the flow by explicit opt-in; never republish it. */
function flowHasClipboardText(flow: Flow) {
  const actions = [...flow.steps, ...(flow.behaviors ?? []).flatMap(behavior => behavior.steps)];
  return actions.some(action => action.kind === 'paste');
}

export function packReport(input: unknown, flow: Flow, options: PackOptions = {}): Uint8Array {
  // A packed report embeds the raw flow; shell steps may carry commands and
  // environment references that must not be published, and paste steps carry
  // clipboard text the report is not allowed to repeat.
  if (flowHasShellDefinitions(flow)) {
    throw new Error('Report packing is unavailable for flows with shell steps');
  }
  if (flowHasClipboardText(flow)) {
    throw new Error('Report packing is unavailable for flows with clipboard text');
  }
  if (!reportCheck.Check(input)) throw new Error('Invalid v1 report');
  if (input.flowId !== flow.id || input.flowSha256 !== hashFlow(flow)) {
    throw new Error('Report and flow do not match');
  }

  const steps = plan(flow);
  const actionEntries = input.entries.filter(entry => entry.kind !== 'setup');
  if (actionEntries.length !== steps.length || steps.some(({ id, action }, index) =>
    actionEntries[index].id !== id || actionEntries[index].kind !== action.kind)) {
    throw new Error('Report timeline does not match the flow');
  }

  const assets = attachAssets(options.assets ?? [], input.entries);
  const assertions = new Map(steps.flatMap(({ id, action }) =>
    action.kind === 'assert' ? [[id, action.check.expect] as const] : []));
  for (const entry of input.entries) {
    if (entry.kind !== 'assert' || !entry.assertion) continue;
    const expected = assertions.get(entry.id);
    if (expected === undefined || canonical(entry.assertion.expected) !== canonical(expected)) {
      throw new Error('Assertion expected value does not match the flow');
    }
    const screenshots = 'screenshots' in entry.assertion ? entry.assertion.screenshots : undefined;
    if (!screenshots) continue;
    const digest = 'baseline' in expected ? expected.baseline.sha256 : undefined;
    for (const [role, path] of Object.entries(screenshots)) {
      if (typeof path !== 'string') continue;
      if (path !== `assets/${entry.id}/assertion-${role}.png`) {
        throw new Error('Assertion evidence path does not match its report entry');
      }
      const asset = assets.find(candidate => `assets/${candidate.path}` === path);
      if (!asset) throw new Error(`Assertion evidence is missing: ${path}`);
      if (role === 'baseline' && digest &&
          createHash('sha256').update(asset.bytes).digest('hex') !== digest) {
        throw new Error('Assertion baseline evidence does not match the flow digest');
      }
    }
  }

  const viewer = renderViewer(input, flow, steps, assets);
  const files: Record<string, Uint8Array> = {
    'index.html': strToU8(viewer.html),
    'report.json': json(input),
    'flow.json': json(flow),
  };
  for (const asset of assets) files[`assets/${asset.path}`] = asset.bytes;
  const manifest = {
    version: 1,
    flowId: input.flowId,
    flowSha256: input.flowSha256,
    reportStartedAt: input.startedAt,
    files: Object.fromEntries(Object.entries(files).map(([path, contents]) => [
      path, { bytes: contents.length, sha256: createHash('sha256').update(contents).digest('hex') },
    ])),
    assets: assets.map(asset => ({
      path: `assets/${asset.path}`,
      ...(asset.entryId ? { entryId: asset.entryId } : {}),
      role: asset.role,
      bytes: asset.bytes.length,
    })),
  };
  // A fixed timestamp keeps packing reproducible for the same report and assets.
  return zipSync({ ...files, 'manifest.json': json(manifest) }, { mtime: new Date(1980, 0, 1) });
}
