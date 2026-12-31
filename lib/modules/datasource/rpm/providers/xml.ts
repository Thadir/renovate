import sax from 'sax';
import { logger } from '../../../../logger/index.ts';
import * as memCache from '../../../../util/cache/memory/index.ts';
import { buildCacheKey } from '../../../../util/cache/package/key.ts';
import { withCache } from '../../../../util/cache/package/with-cache.ts';
import * as fs from '../../../../util/fs/index.ts';
import type { Http } from '../../../../util/http/index.ts';
import { regEx } from '../../../../util/regex.ts';
import type { ReleaseResult } from '../../types.ts';
import { datasource } from '../common.ts';
import {
  buildReleaseResult,
  formatRpmVersion,
  getCachedDecompressedFile,
} from './common.ts';

const checksumFileRegex = regEx(/\/[a-f\d]{32,128}-primary\.xml(?:\.\w+)?$/);

type RpmPackageIndex = Map<string, Set<string>>;

interface CachedRpmPackageIndex {
  fileId: string;
  index: Promise<RpmPackageIndex>;
}

export class RpmXmlMetadataProvider {
  readonly metadataType = 'primary' as const;

  private readonly http: Http;

  constructor(http: Http) {
    this.http = http;
  }

  async getReleases(
    primaryUrl: string,
    packageName: string,
  ): Promise<ReleaseResult | null> {
    const index = await this.getIndex(primaryUrl);
    const result = buildReleaseResult(index.get(packageName) ?? new Set());
    if (!result) {
      logger.trace(
        `No releases found for package ${packageName} in ${primaryUrl}`,
      );
    }

    return result;
  }

  /**
   * Returns the versions of every package in the primary.xml, parsed once per file and shared between lookups.
   */
  private async getIndex(primaryUrl: string): Promise<RpmPackageIndex> {
    if (checksumFileRegex.test(primaryUrl)) {
      return await this.getSharedIndex(primaryUrl, 'checksum', () =>
        this.getPersistedIndex(primaryUrl),
      );
    }

    const primaryXmlFile = await this.getPrimaryXmlFile(primaryUrl);
    const stats = await fs.statCacheFile(primaryXmlFile);
    const fileId = `${stats?.ino}:${stats?.mtimeMs}:${stats?.size}`;

    return await this.getSharedIndex(primaryUrl, fileId, () =>
      this.parseIndex(primaryUrl, primaryXmlFile),
    );
  }

  private async getSharedIndex(
    primaryUrl: string,
    fileId: string,
    loadIndex: () => Promise<RpmPackageIndex>,
  ): Promise<RpmPackageIndex> {
    const cacheKey = buildCacheKey('rpm-primary-index', primaryUrl);

    // No await between get and set, otherwise concurrent lookups would each start a parse.
    let cached = memCache.get<CachedRpmPackageIndex | undefined>(cacheKey);
    if (cached?.fileId !== fileId) {
      cached = { fileId, index: loadIndex() };
      memCache.set(cacheKey, cached);
    }

    try {
      return await cached.index;
    } catch (err) {
      memCache.set(cacheKey, undefined);
      throw err;
    }
  }

  /**
   * Keeps the index in the package cache. Only for URLs with a checksum, because their content never changes.
   */
  private async getPersistedIndex(
    primaryUrl: string,
  ): Promise<RpmPackageIndex> {
    const entries = await withCache(
      {
        namespace: `datasource-${datasource}`,
        key: buildCacheKey('primary-index', primaryUrl),
        ttlMinutes: 7 * 24 * 60,
        public: true,
      },
      async () => {
        const primaryXmlFile = await this.getPrimaryXmlFile(primaryUrl);
        const index = await this.parseIndex(primaryUrl, primaryXmlFile);
        return Array.from(index, ([name, versions]): [string, string[]] => [
          name,
          [...versions],
        ]);
      },
    );

    return new Map(
      entries.map(([name, versions]) => [name, new Set(versions)]),
    );
  }

  private getPrimaryXmlFile(primaryUrl: string): Promise<string> {
    return getCachedDecompressedFile(this.http, primaryUrl, 'xml');
  }

  private async parseIndex(
    primaryUrl: string,
    primaryXmlFile: string,
  ): Promise<RpmPackageIndex> {
    const index: RpmPackageIndex = new Map();
    let insidePackage = false;
    let insideName = false;
    let packageName: string | null = null;

    const saxParser = sax.createStream(true, {
      lowercase: true,
      trim: true,
    });

    saxParser.on('opentag', (node: sax.Tag) => {
      if (node.name === 'package' && node.attributes.type === 'rpm') {
        insidePackage = true;
        packageName = null;
      }
      if (insidePackage && node.name === 'name') {
        insideName = true;
      }
      if (insidePackage && packageName && node.name === 'version') {
        const version = formatRpmVersion(
          node.attributes.ver,
          node.attributes.rel,
        );
        if (version) {
          const versions = index.get(packageName);
          if (versions) {
            versions.add(version);
          } else {
            index.set(packageName, new Set([version]));
          }
        }
      }
    });
    saxParser.on('text', (text: string) => {
      if (insidePackage && insideName) {
        packageName = text.trim();
      }
    });
    saxParser.on('closetag', (tag: string) => {
      if (tag === 'name' && insidePackage) {
        insideName = false;
      }
      if (tag === 'package') {
        insidePackage = false;
        packageName = null;
      }
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      saxParser.on('error', (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        logger.debug(`SAX parsing error in ${primaryUrl}: ${err.message}`);
        setImmediate(() => saxParser.removeAllListeners());
        reject(err);
      });
      saxParser.on('end', () => {
        settled = true;
        setImmediate(() => saxParser.removeAllListeners());
        resolve();
      });
      fs.createCacheReadStream(primaryXmlFile).pipe(saxParser);
    });

    return index;
  }
}
