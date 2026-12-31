import sax from 'sax';
import { logger } from '../../../../logger/index.ts';
import * as memCache from '../../../../util/cache/memory/index.ts';
import { buildCacheKey } from '../../../../util/cache/package/key.ts';
import * as fs from '../../../../util/fs/index.ts';
import type { Http } from '../../../../util/http/index.ts';
import type { ReleaseResult } from '../../types.ts';
import {
  buildReleaseResult,
  formatRpmVersion,
  getCachedDecompressedFile,
} from './common.ts';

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
    const primaryXmlFile = await getCachedDecompressedFile(
      this.http,
      primaryUrl,
      'xml',
    );
    const stats = await fs.statCacheFile(primaryXmlFile);
    const fileId = `${stats?.ino}:${stats?.mtimeMs}:${stats?.size}`;
    const cacheKey = buildCacheKey('rpm-primary-index', primaryUrl);

    // No await between get and set, otherwise concurrent lookups would each start a parse.
    let cached = memCache.get<CachedRpmPackageIndex | undefined>(cacheKey);
    if (cached?.fileId !== fileId) {
      cached = { fileId, index: this.parseIndex(primaryUrl, primaryXmlFile) };
      memCache.set(cacheKey, cached);
    }

    try {
      return await cached.index;
    } catch (err) {
      memCache.set(cacheKey, undefined);
      throw err;
    }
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
