import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import type {
  Arch, Platform, ReleaseChannel, ReleaseRecord, UpdateManifest,
} from '../../shared/src/protocol.js';
import { limits, sha256Pattern } from '../../shared/src/protocol.js';
import type { ServerStore } from './server-store.js';
import type { ServerSettings } from './server-config.js';
import { errors, isRecord } from './http.js';
import { paths } from '../../shared/src/protocol.js';

const versionPattern = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const filenamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const platforms = new Set(['macos', 'windows', 'linux']);
const arches = new Set(['arm64', 'x64', 'universal']);
const channels = new Set(['stable', 'beta', 'canary']);

function compareVersion(left: string, right: string) {
  const parse = (value: string) => {
    const [core, prerelease] = value.replace(/^v/, '').split('+')[0].split('-', 2);
    const numbers = core.split('.').map(part => Number(part));
    return { numbers, prerelease: prerelease ?? '' };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index++) {
    const delta = (a.numbers[index] ?? 0) - (b.numbers[index] ?? 0);
    if (delta !== 0) return delta;
  }
  if (a.prerelease === b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  return a.prerelease.localeCompare(b.prerelease);
}

export class ReleaseService {
  constructor(
    private readonly store: ServerStore,
    private readonly settings: ServerSettings,
  ) {}

  create(value: unknown) {
    if (!isRecord(value)) throw errors.badRequest('Release metadata must be an object');
    const version = value.version;
    if (typeof version !== 'string' || !versionPattern.test(version)) {
      throw errors.badRequest('version must be a semantic version');
    }
    const platform = value.platform;
    if (typeof platform !== 'string' || !platforms.has(platform)) {
      throw errors.badRequest('platform must be macos, windows or linux');
    }
    const arch = value.arch;
    if (typeof arch !== 'string' || !arches.has(arch)) {
      throw errors.badRequest('arch must be arm64, x64 or universal');
    }
    const channel = value.channel ?? this.settings.releaseChannel;
    if (typeof channel !== 'string' || !channels.has(channel)) {
      throw errors.badRequest('channel must be stable, beta or canary');
    }
    const filename = value.filename;
    if (typeof filename !== 'string' || !filenamePattern.test(filename)) {
      throw errors.badRequest('filename must be a safe base name');
    }
    const bytes = value.bytes;
    if (!Number.isInteger(bytes) || (bytes as number) < 1 || (bytes as number) > limits.maxReleaseBytes) {
      throw errors.badRequest(`bytes must be an integer from 1 to ${limits.maxReleaseBytes}`);
    }
    const sha256 = value.sha256;
    if (typeof sha256 !== 'string' || !sha256Pattern.test(sha256)) {
      throw errors.badRequest('sha256 must be a lowercase SHA-256');
    }
    const notes = value.notes;
    if (notes !== undefined && (typeof notes !== 'string' || notes.length > 10_000)) {
      throw errors.badRequest('notes must be a string of at most 10000 characters');
    }
    if (value.mandatory !== undefined && typeof value.mandatory !== 'boolean') {
      throw errors.badRequest('mandatory must be a boolean');
    }
    const duplicate = this.store.state.releases.find(release =>
      release.version === version && release.platform === platform && release.arch === arch &&
      release.channel === channel && release.state === 'ready');
    if (duplicate) throw errors.conflict('RELEASE_EXISTS', 'This version/platform/arch/channel is already published');
    const record: ReleaseRecord = {
      id: `rel_${randomBytes(10).toString('hex')}`,
      version,
      platform: platform as Platform,
      arch: arch as Arch,
      channel: channel as ReleaseChannel,
      filename,
      bytes: bytes as number,
      sha256,
      ...(notes === undefined ? {} : { notes }),
      ...(value.mandatory === undefined ? {} : { mandatory: value.mandatory }),
      state: 'draft',
      createdAt: new Date().toISOString(),
    };
    this.store.addRelease(record);
    return record;
  }

  /** Stream the artifact to disk, hashing it as it arrives. */
  async uploadArtifact(release: ReleaseRecord, request: IncomingMessage) {
    if (release.state !== 'draft') throw errors.conflict('RELEASE_FINALIZED', 'The artifact is already uploaded');
    const declared = request.headers['content-length'];
    if (typeof declared !== 'string' || !/^\d+$/.test(declared)) {
      throw errors.badRequest('Release uploads require Content-Length');
    }
    if (Number(declared) !== release.bytes) {
      throw errors.badRequest(`Content-Length must be ${release.bytes}`);
    }
    if (request.headers['content-encoding'] !== undefined) {
      throw errors.unsupported('Release uploads must use raw request bytes');
    }
    await mkdir(this.store.releaseDir(release.id), { recursive: true, mode: 0o700 });
    const target = this.store.releaseArtifactPath(release);
    const temporary = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    const handle = await open(temporary, 'wx', 0o600);
    const hash = createHash('sha256');
    let bytes = 0;
    try {
      for await (const chunk of request) {
        const buffer = chunk as Buffer;
        bytes += buffer.length;
        if (bytes > release.bytes || bytes > limits.maxReleaseBytes) {
          throw errors.tooLarge('The release artifact exceeds the declared size');
        }
        hash.update(buffer);
        await handle.write(buffer);
      }
      if (bytes !== release.bytes) throw errors.badRequest(`The artifact must be ${release.bytes} bytes`);
      const digest = hash.digest('hex');
      if (digest !== release.sha256) throw errors.conflict('RELEASE_DIGEST_MISMATCH',
        'The artifact digest does not match the release metadata');
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(temporary, { force: true });
      throw error;
    }
    await handle.close();
    await rename(temporary, target);
    release.state = 'ready';
    release.publishedAt = new Date().toISOString();
    await this.store.persist();
    return release;
  }

  manifest(currentVersion: string | undefined, platform: Platform, arch: Arch, channel: ReleaseChannel): UpdateManifest {
    const candidates = this.store.state.releases
      .filter(release => release.state === 'ready' && release.platform === platform && release.arch === arch &&
        release.channel === channel)
      .sort((left, right) => compareVersion(right.version, left.version));
    const latest = candidates[0];
    if (!latest) return { available: false, currentVersion };
    return {
      available: currentVersion === undefined || compareVersion(latest.version, currentVersion) > 0,
      currentVersion,
      latest: {
        id: latest.id,
        version: latest.version,
        platform: latest.platform,
        arch: latest.arch,
        channel: latest.channel,
        filename: latest.filename,
        bytes: latest.bytes,
        sha256: latest.sha256,
        ...(latest.notes === undefined ? {} : { notes: latest.notes }),
        mandatory: latest.mandatory ?? false,
        url: paths.releaseArtifact(latest.id),
        ...(latest.publishedAt === undefined ? {} : { publishedAt: latest.publishedAt }),
      },
    };
  }

  async artifact(release: ReleaseRecord) {
    if (release.state !== 'ready') throw errors.notFound('The release artifact is not ready');
    const path = this.store.releaseArtifactPath(release);
    let info;
    try {
      info = await stat(path);
    } catch {
      throw errors.notFound('The release artifact is missing');
    }
    return { path, bytes: info.size };
  }

  async remove(release: ReleaseRecord) {
    await rm(this.store.releaseDir(release.id), { recursive: true, force: true });
    this.store.state.releases = this.store.state.releases.filter(item => item.id !== release.id);
    this.store.releasesById.delete(release.id);
    await this.store.persist();
  }

  list() {
    return [...this.store.state.releases].sort((left, right) =>
      right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id));
  }
}
