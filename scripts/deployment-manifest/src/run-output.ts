import fs from 'node:fs';
import path from 'node:path';
import { CONSUMERS } from './consumers.js';
import { buildManifest, loadRecords, readRecord, serialize, type Manifest } from './manifest.js';
import { MANIFEST_PATH, REPO_ROOT, recordPath, repoPath } from './paths.js';
import { committedFile, dirtyPaths } from './provenance.js';
import type { Journal } from './stellar-deploy.js';

const relative = (file: string) => path.relative(REPO_ROOT, file).split(path.sep).join('/');

/** Whether deployments/stellar/<network>.json is the record this run wrote. */
function isRunRecord(journal: Journal): boolean {
  const file = recordPath('stellar', journal.recordNetwork);
  if (!fs.existsSync(file)) return false;
  const { deployment, errors } = readRecord('stellar', file);
  if (!deployment || errors.length) return false;
  return (
    deployment.recordedBy === 'deploy-script' &&
    deployment.networkId === journal.networkPassphrase &&
    journal.contracts.every((c) => {
      const recorded = deployment.contracts.find((r) => r.name === c.name);
      return (
        c.contractId !== null &&
        recorded?.id === c.contractId &&
        recorded.sourceCommit === journal.sourceCommit &&
        recorded.artifactHash.value === c.wasmHash
      );
    })
  );
}

/** What `build` writes to `rel`, starting from the committed file, or null if it does not. */
function generatedContent(rel: string, manifest: Manifest): string | null {
  if (rel === relative(MANIFEST_PATH)) return serialize(manifest);
  const committed = committedFile(rel);
  if (committed === null) return null;
  for (const consumer of CONSUMERS) {
    const content = consumer.render?.(rel, committed, manifest);
    if (content !== undefined && content !== null) return content;
  }
  return null;
}

/**
 * Tracked files that differ from HEAD, leaving out what recording this run
 * generated. A run that stopped after writing its record leaves the manifest and
 * its consumers modified; that does not change what was built from the commit.
 *
 * Nothing is excused by path alone: this run's record must be on disk, and a
 * file must be byte for byte what `build` makes of its committed version, so an
 * edit to a generated file still counts as a change.
 */
export function changedSources(journal?: Journal): string[] {
  const dirty = dirtyPaths();
  if (!dirty.length || !journal || !isRunRecord(journal)) return dirty;
  const { records, errors } = loadRecords();
  if (errors.length) return dirty;
  const manifest = buildManifest(records.map((r) => r.deployment));
  const ownRecord = relative(recordPath('stellar', journal.recordNetwork));
  return dirty.filter((rel) => {
    if (rel === ownRecord) return false;
    const file = repoPath(rel);
    if (!fs.existsSync(file)) return true;
    return fs.readFileSync(file, 'utf8') !== generatedContent(rel, manifest);
  });
}
