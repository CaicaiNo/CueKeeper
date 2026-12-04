import type { AssertCheck, ScreenshotExpectation, StringExpectation } from './contracts.js';

const regionPixelLimit = 16_777_216;
const framePixelLimit = 33_554_432;

export class AssertionConfigFault extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

export function normalizeWhitespace(value: string, whitespace?: 'trim' | 'collapse') {
  if (whitespace === 'collapse') return value.replace(/\s+/g, ' ').trim();
  if (whitespace === 'trim') return value.trim();
  return value;
}

function isStringExpectation(expect: AssertCheck['expect']): boolean {
  return expect.property !== 'exists' && expect.property !== 'visible' && expect.property !== 'screenshot';
}

/** Validates assertion rules that JSON schema cannot express. */
export function validateAssertCheck(check: AssertCheck, where: string) {
  const expect = check.expect;
  const labeled = (message: string) => `${where}: ${message}`;
  const string = isStringExpectation(expect) ? expect as StringExpectation : undefined;
  if (string) {
    if (string.normalize && Object.keys(string.normalize).length === 0) {
      throw new AssertionConfigFault('ASSERTION_INVALID_MATCH', labeled('normalize needs at least one option'));
    }
    if ('matches' in string) {
      if (!string.matches.length) {
        throw new AssertionConfigFault('ASSERTION_INVALID_MATCH', labeled('matches needs a regular expression'));
      }
      try {
        new RegExp(string.matches, 'u');
      } catch {
        throw new AssertionConfigFault('ASSERTION_INVALID_MATCH', labeled('matches is not a valid ECMAScript Unicode regular expression'));
      }
    }
    if ('contains' in string && !normalizeWhitespace(string.contains, string.normalize?.whitespace).trim()) {
      throw new AssertionConfigFault('ASSERTION_INVALID_MATCH', labeled('contains becomes empty after whitespace normalization'));
    }
  }
  if (expect.property === 'screenshot') {
    const { region, baseline } = expect as ScreenshotExpectation;
    if (region.x + region.width > baseline.frameWidth || region.y + region.height > baseline.frameHeight) {
      throw new AssertionConfigFault('ASSERTION_REGION_INVALID', labeled('region extends beyond the baseline frame'));
    }
    if (region.width * region.height > regionPixelLimit || baseline.frameWidth * baseline.frameHeight > framePixelLimit) {
      throw new AssertionConfigFault('ASSERTION_REGION_INVALID', labeled('region or baseline frame exceeds the pixel limit'));
    }
  }
}
