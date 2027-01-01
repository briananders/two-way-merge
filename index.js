#! /usr/bin/env node

import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'fs-extra';
import { program } from 'commander';
import { assertNoSymlinks, atomicWrite, listEntries, relativeKey, resolveKey, validateDirectories, validateDirectory, validateRelativeKey } from './src/filesystem.js';

export const DELETIONS_FILE = '.two-way-merge-deletions.json';
export const SYNC_CATALOG_FILE = '.two-way-merge-catalog.json';
const STATE_FILES = new Set([DELETIONS_FILE, SYNC_CATALOG_FILE]);

/** Load versioned state, treating only a missing file as empty rather than hiding corruption. */
function loadState(directory, filename, property) {
  const root = validateDirectory(directory);
  const statePath = resolveKey(root, '/' + filename);
  if (!fs.existsSync(statePath)) return new Set();
  let state;
  try {
    state = fs.readJsonSync(statePath);
  } catch (error) {
    throw new Error(`Invalid sync state JSON in ${statePath}: ${error.message}`);
  }
  if (!state || state.version !== 1 || !Array.isArray(state[property])) {
    throw new Error(`Invalid versioned sync state in ${statePath}`);
  }
  const values = new Set();
  for (const entry of state[property]) {
    validateRelativeKey(entry);
    if (STATE_FILES.has(entry.slice(1).toLowerCase())) throw new Error('Sync state cannot refer to its own metadata.');
    resolveKey(root, entry);
    values.add(entry);
  }
  return values;
}

/** Validate the complete state before atomically replacing the prior metadata file. */
function saveState(directory, filename, property, entries) {
  const root = validateDirectory(directory);
  if (!(entries instanceof Set)) throw new TypeError('Sync state must be a Set of paths.');
  const values = [...entries];
  for (const entry of values) {
    validateRelativeKey(entry);
    if (STATE_FILES.has(entry.slice(1).toLowerCase())) throw new Error('Sync state cannot refer to its own metadata.');
    resolveKey(root, entry);
  }
  atomicWrite(resolveKey(root, '/' + filename), temporary => {
    fs.writeJsonSync(temporary, { version: 1, [property]: values.sort() }, { spaces: 2, flag: 'wx' });
  });
}

/** Read deletion tombstones without treating malformed metadata as an empty history. */
export function loadDeletions(directory) {
  return loadState(directory, DELETIONS_FILE, 'deletions');
}

/** Persist a validated, sorted deletion history without partially replacing existing state. */
export function saveDeletions(directory, deletions) {
  saveState(directory, DELETIONS_FILE, 'deletions', deletions);
}

/** Read the last successful shared-file catalog used to identify intentional deletions. */
export function loadCatalog(directory) {
  return loadState(directory, SYNC_CATALOG_FILE, 'synced');
}

/** Persist only validated shared paths after a successful synchronization. */
export function saveCatalog(directory, catalog) {
  saveState(directory, SYNC_CATALOG_FILE, 'synced', catalog);
}

/** Combine tombstones without mutating any input collection. */
export function mergeDeletionSets(...sets) {
  const merged = new Set();
  for (const entries of sets) {
    if (!(entries instanceof Set)) throw new TypeError('Deletion collections must be Sets.');
    for (const entry of entries) merged.add(validateRelativeKey(entry));
  }
  return merged;
}

/** Identify shared relative paths using root-aware containment rather than string slicing. */
export function findConflicts(directories, files) {
  const destinationKeys = new Set(files.b.map(filename => relativeKey(directories.b, filename)));
  return files.a.map(filename => relativeKey(directories.a, filename)).filter(key => destinationKeys.has(key));
}

/** Select files absent from the conflict set without changing caller-owned arrays. */
export function findNonConflicts(files, root, conflicts) {
  const conflictKeys = new Set(conflicts);
  return files.filter(filename => !conflictKeys.has(relativeKey(root, filename)));
}

/** Hash a regular file without silently dereferencing a symlink. */
export function getFileHash(filename) {
  assertNoSymlinks(filename);
  if (!fs.statSync(filename).isFile()) throw new Error(`Expected a regular file: ${filename}`);
  const hash = createHash('sha256');
  const descriptor = fs.openSync(filename, 'r');
  const buffer = Buffer.alloc(1024 * 1024);
  try {
    let bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, null);
    while (bytesRead > 0) {
      hash.update(buffer.subarray(0, bytesRead));
      bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, null);
    }
  } finally {
    fs.closeSync(descriptor);
  }
  return hash.digest('hex');
}

/** Copy validated regular files atomically and preserve timestamps before exposing each result. */
export function copyTo(files, source, destination, deletions = new Set()) {
  const directories = validateDirectories(source, destination);
  const validatedFiles = files.map(filename => {
    const key = relativeKey(directories.a, filename);
    return { key, input: resolveKey(directories.a, key), output: resolveKey(directories.b, key) };
  });
  for (const { key, input, output } of validatedFiles) {
    const statistics = fs.lstatSync(input);
    if (statistics.isDirectory()) continue;
    if (!statistics.isFile()) throw new Error(`Expected a regular file: ${input}`);
    if (deletions.has(key)) {
      fs.unlinkSync(input);
      continue;
    }
    atomicWrite(output, temporary => {
      fs.copyFileSync(input, temporary, fs.constants.COPYFILE_EXCL);
      fs.utimesSync(temporary, statistics.atime, statistics.mtime);
    });
  }
}

/** Plan one conflict without changing either input, rejecting ambiguous timestamp or type choices. */
function planConflict(key, directories, deletions) {
  const sourceFile = resolveKey(directories.a, key);
  const destinationFile = resolveKey(directories.b, key);
  if (deletions.has(key)) return { remove: deletionTargets(directories, key) };
  const sourceStats = fs.statSync(sourceFile);
  const destinationStats = fs.statSync(destinationFile);
  if (sourceStats.isDirectory() && destinationStats.isDirectory()) return null;
  if (sourceStats.isDirectory() !== destinationStats.isDirectory()) throw new Error(`File/directory conflict: ${key}`);
  if (getFileHash(sourceFile) === getFileHash(destinationFile)) return null;
  if (sourceStats.mtimeMs === destinationStats.mtimeMs) throw new Error(`Unresolved equal-timestamp conflict: ${key}`);
  if (sourceStats.mtimeMs > destinationStats.mtimeMs) return { input: sourceFile, source: directories.a, destination: directories.b };
  return { input: destinationFile, source: directories.b, destination: directories.a };
}

/** Validate the entire conflict set before atomically copying any newer file. */
export function copyConflicts(conflicts, roots, deletions = new Set()) {
  const directories = validateDirectories(roots.a, roots.b);
  const plans = conflicts.map(key => planConflict(key, directories, deletions));
  applyConflicts(plans);
}

/** Execute only plans produced after validating both roots. */
function applyConflicts(plans) {
  for (const plan of plans) {
    if (!plan) continue;
    if (plan.remove) {
      for (const filename of plan.remove) fs.unlinkSync(filename);
    } else {
      copyTo([plan.input], plan.source, plan.destination);
    }
  }
}

/** Never let an old file record authorize removing an entire replacement directory. */
function deletionTargets(directories, key) {
  validateRelativeKey(key);
  if (STATE_FILES.has(key.slice(1).toLowerCase())) throw new Error('Cannot delete sync metadata.');
  const targets = [];
  for (const root of Object.values(directories)) {
    const filename = resolveKey(root, key);
    if (!fs.existsSync(filename)) continue;
    if (!fs.lstatSync(filename).isFile()) throw new Error(`Deletion requires a regular file: ${key}`);
    targets.push(filename);
  }
  return targets;
}

/** Validate both marker copies and the affected files before consuming a deletion request. */
function planMarker(directories, markerKey) {
  if (typeof markerKey !== 'string' || !markerKey.endsWith('.delete')) throw new Error('Expected a .delete marker path.');
  const key = markerKey.slice(0, -'.delete'.length);
  if (key.endsWith('.delete')) throw new Error('Nested deletion markers are ambiguous.');
  const targets = deletionTargets(directories, key);
  const markers = [];
  for (const root of Object.values(directories)) {
    const filename = resolveKey(root, markerKey);
    if (!fs.existsSync(filename)) continue;
    const stats = fs.lstatSync(filename);
    if (!stats.isFile() || stats.size !== 0) throw new Error(`Expected an empty marker file: ${markerKey}`);
    markers.push(filename);
  }
  if (targets.length && !markers.length) throw new Error('Missing deletion marker.');
  return { key, targets, markers };
}

/** Consume the marker last so an interrupted file removal can be retried. */
function applyMarker(plan) {
  for (const filename of [...plan.targets, ...plan.markers]) fs.unlinkSync(filename);
  return plan.key;
}

/** Delete only regular files requested by a validated empty marker. */
export function attemptDelete(roots, markerKey) {
  return applyMarker(planMarker(validateDirectories(roots.a, roots.b), markerKey));
}

/** Enumerate ordinary sync entries while keeping implementation metadata out of user data. */
function syncEntries(root) {
  return listEntries(root).filter(filename => !STATE_FILES.has(path.relative(root, filename)));
}

/** Reject keys that would alias on a case-insensitive or normalization-insensitive volume. */
function registerSpelling(spellings, key) {
  const identity = key.normalize('NFC').toLowerCase();
  const prior = spellings.get(identity);
  if (prior && prior !== key) {
    throw new Error(`Ambiguous sync paths: ${JSON.stringify(prior)} and ${JSON.stringify(key)}`);
  }
  spellings.set(identity, key);
}

/** Compare both trees, marker targets and historical records before interpreting a missing path. */
function collectMarkers(directories, files, catalogs, deletions) {
  const markerKeys = new Set();
  const spellings = new Map();
  for (const name of STATE_FILES) registerSpelling(spellings, '/' + name);
  for (const key of deletions) registerSpelling(spellings, key);
  for (const side of ['a', 'b']) {
    for (const key of catalogs[side]) registerSpelling(spellings, key);
    for (const filename of files[side]) {
      const key = relativeKey(directories[side], filename);
      registerSpelling(spellings, key);
      if (key.endsWith('.delete')) {
        registerSpelling(spellings, key.slice(0, -'.delete'.length));
        markerKeys.add(key);
      }
    }
  }
  return [...markerKeys].map(key => planMarker(directories, key));
}

/** Collect and validate every request before making the first change to either tree. */
function prepareSync(source, destination) {
  const directories = validateDirectories(source, destination);
  const files = { a: syncEntries(directories.a), b: syncEntries(directories.b) };
  const catalogs = { a: loadCatalog(directories.a), b: loadCatalog(directories.b) };
  const deletions = mergeDeletionSets(loadDeletions(directories.a), loadDeletions(directories.b));
  const markers = collectMarkers(directories, files, catalogs, deletions);
  for (const plan of markers) deletions.add(plan.key);
  return { directories, files, catalogs, deletions, markers };
}

/** Persist explicit deletion history separately from one-time catalog removals. */
function cleanMarkers({ directories, markers, deletions }) {
  if (!markers.length) return;
  for (const root of Object.values(directories)) saveDeletions(root, deletions);
  for (const plan of markers) applyMarker(plan);
}

/** Process explicit markers only, leaving ordinary missing files for a full merge. */
export function clean(source, destination) {
  cleanMarkers(prepareSync(source, destination));
}

/** Only a path previously shared by both sides can imply deletion without a marker. */
function planRemovals({ directories, deletions, catalogs }) {
  const removals = new Set();
  for (const key of deletions) {
    for (const filename of deletionTargets(directories, key)) removals.add(filename);
  }
  for (const key of catalogs.a) {
    if (!catalogs.b.has(key)) continue;
    const targets = deletionTargets(directories, key);
    if (targets.length === 1) removals.add(targets[0]);
  }
  return removals;
}

/** Snapshot shared regular files only after copying and conflict resolution have succeeded. */
function saveSharedCatalog(directories) {
  const sourceKeys = syncEntries(directories.a).filter(filename => fs.statSync(filename).isFile()).map(filename => relativeKey(directories.a, filename));
  const destinationKeys = new Set(syncEntries(directories.b).filter(filename => fs.statSync(filename).isFile()).map(filename => relativeKey(directories.b, filename)));
  const shared = new Set(sourceKeys.filter(key => destinationKeys.has(key)));
  for (const root of Object.values(directories)) saveCatalog(root, shared);
}

/** Synchronize independent roots, preserving validated deletion history and rejecting ambiguous data. */
export function merge(source, destination) {
  const sync = prepareSync(source, destination);
  const { directories, files, markers, deletions } = sync;
  const removals = planRemovals(sync);
  for (const plan of markers) {
    for (const marker of plan.markers) removals.add(marker);
  }
  // Resolve conflicts against the projected trees so a conflict leaves markers intact.
  files.a = files.a.filter(filename => !removals.has(filename));
  files.b = files.b.filter(filename => !removals.has(filename));
  const conflicts = findConflicts(directories, files);
  const plans = conflicts.map(key => planConflict(key, directories, deletions));
  if (deletions.size > 0) {
    for (const root of Object.values(directories)) saveDeletions(root, deletions);
  }
  for (const filename of removals) fs.unlinkSync(filename);
  applyConflicts(plans);
  copyTo(findNonConflicts(files.a, directories.a, conflicts), directories.a, directories.b);
  copyTo(findNonConflicts(files.b, directories.b, conflicts), directories.b, directories.a);
  saveSharedCatalog(directories);
}

// npm installs the executable as a symlink, while import.meta.url identifies the real file.
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  program.command('merge <dirA> <dirB>').description('Syncs two directories to have the same contents').action(merge);
  program.parse();
}
