import type { Node } from '@cuekeeper/shared/locator';

/**
 * Read-only Web AX coverage evidence. The locator plan prefers AX semantics;
 * this summary says how much of a web subtree AX actually names, and which
 * controls are only pixels or DOM identity. It is evidence for deciding whether
 * an optional DOM/CDP bridge is worth its second element model.
 *
 * Only accessible names and identifiers are reported. A text field's value and
 * a page's text content are never included.
 */

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WebAxNodeEvidence {
  role: string;
  label?: string;
  identifier?: string;
  bounds?: Bounds;
  ref?: string;
}

export interface WebAxAreaCoverage {
  webarea: WebAxNodeEvidence;
  totalNodes: number;
  descendantNodes: number;
  namedNodes: number;
  namedRatio: number | null;
  identifierNodes: number;
  identifierRatio: number | null;
  interactiveNodes: number;
  namedInteractiveNodes: number;
  namedInteractiveRatio: number | null;
  unnamedInteractiveCount: number;
  unnamedInteractive: WebAxNodeEvidence[];
  textFields: number;
  secureFields: number;
  nestedWebareas: number;
  canvasNodes: number;
  imageNodes: number;
  unnamedImages: number;
  roleHistogram: Record<string, number>;
}

export interface WebAxCoverage {
  webareaCount: number;
  webNodes: number;
  webInteractiveNodes: number;
  unnamedWebInteractiveCount: number;
  canvasNodes: number;
  nestedWebareas: number;
  gaps: Array<'no_web_content' | 'unnamed_interactive_controls' | 'canvas_pixels' | 'nested_webareas'>;
  webareas: WebAxAreaCoverage[];
}

const interactiveRoles = new Set([
  'button', 'toolbar button', 'menu button', 'pop up button', 'popupbutton', 'link', 'textfield',
  'textarea', 'textbox', 'searchfield', 'combobox', 'checkbox', 'radio', 'radiobutton', 'slider',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'switch', 'disclosure triangle',
]);
const textRoles = new Set(['textfield', 'textarea', 'textbox', 'searchfield', 'combobox']);

function walk(node: Node, visit: (node: Node) => void): void {
  visit(node);
  for (const child of node.children) walk(child, visit);
}

function labelOf(node: Node): string {
  return (node.name ?? '').trim().slice(0, 80);
}

function describe(node: Node): WebAxNodeEvidence {
  const label = labelOf(node);
  return {
    role: node.role,
    ...(label ? { label } : {}),
    ...(node.identifier ? { identifier: node.identifier.slice(0, 512) } : {}),
    ...(node.bounds ? { bounds: node.bounds } : {}),
    ...(node.ref ? { ref: node.ref } : {}),
  };
}

function histogram(nodes: Node[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const node of nodes) counts.set(node.role, (counts.get(node.role) ?? 0) + 1);
  return Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1]));
}

function ratio(part: number, whole: number): number | null {
  return whole ? Number((part / whole).toFixed(3)) : null;
}

function analyzeArea(root: Node): WebAxAreaCoverage {
  const nodes: Node[] = [];
  walk(root, node => nodes.push(node));
  const descendants = nodes.filter(node => node !== root);
  const interactive = descendants.filter(node => interactiveRoles.has(node.role));
  const named = descendants.filter(node => labelOf(node) || node.identifier);
  const identified = descendants.filter(node => node.identifier);
  const textFields = descendants.filter(node => textRoles.has(node.role));
  const nested = descendants.filter(node => node.role === 'webarea');
  const canvas = descendants.filter(node => node.role === 'canvas');
  const images = descendants.filter(node => node.role === 'image');
  const unnamedInteractive = interactive.filter(node => !labelOf(node) && !node.identifier);
  return {
    webarea: describe(root),
    totalNodes: nodes.length,
    descendantNodes: descendants.length,
    namedNodes: named.length,
    namedRatio: ratio(named.length, descendants.length),
    identifierNodes: identified.length,
    identifierRatio: ratio(identified.length, descendants.length),
    interactiveNodes: interactive.length,
    namedInteractiveNodes: interactive.length - unnamedInteractive.length,
    namedInteractiveRatio: ratio(interactive.length - unnamedInteractive.length, interactive.length),
    unnamedInteractiveCount: unnamedInteractive.length,
    unnamedInteractive: unnamedInteractive.slice(0, 20).map(describe),
    textFields: textFields.length,
    secureFields: descendants.filter(node => node.secure).length,
    nestedWebareas: nested.length,
    canvasNodes: canvas.length,
    imageNodes: images.length,
    unnamedImages: images.filter(node => !labelOf(node)).length,
    roleHistogram: histogram(descendants),
  };
}

/** Summarize every `webarea` subtree of one window snapshot. */
export function analyzeWebAx(tree: Node): WebAxCoverage {
  const webareas: WebAxAreaCoverage[] = [];
  walk(tree, node => {
    if (node.role === 'webarea') webareas.push(analyzeArea(node));
  });
  const webNodes = webareas.reduce((sum, area) => sum + area.descendantNodes, 0);
  const interactive = webareas.reduce((sum, area) => sum + area.interactiveNodes, 0);
  const unnamed = webareas.reduce((sum, area) => sum + area.unnamedInteractiveCount, 0);
  const canvas = webareas.reduce((sum, area) => sum + area.canvasNodes, 0);
  const nested = webareas.reduce((sum, area) => sum + area.nestedWebareas, 0);
  const gaps: WebAxCoverage['gaps'] = [];
  if (!webareas.length) gaps.push('no_web_content');
  if (unnamed > 0) gaps.push('unnamed_interactive_controls');
  if (canvas > 0) gaps.push('canvas_pixels');
  if (nested > 0) gaps.push('nested_webareas');
  return {
    webareaCount: webareas.length,
    webNodes,
    webInteractiveNodes: interactive,
    unnamedWebInteractiveCount: unnamed,
    canvasNodes: canvas,
    nestedWebareas: nested,
    gaps,
    webareas,
  };
}
