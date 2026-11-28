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
    if (STATE_FILES.has(entry.slice(1))) throw new Error('Sync state cannot refer to its own metadata.');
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
    if (STATE_FILES.has(entry.slice(1))) throw new Error('Sync state cannot refer to its own metadata.');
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
      fs.removeSync(input);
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
  if (deletions.has(key)) return { remove: [sourceFile, destinationFile] };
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
  for (const plan of plans) {
    if (!plan) continue;
    if (plan.remove) {
      for (const filename of plan.remove) fs.removeSync(filename);
    } else {
      copyTo([plan.input], plan.source, plan.destination);
    }
  }
}

/** Delete only a valid marker's contained target and marker, returning its canonical tombstone. */
export function attemptDelete(roots, markerKey) {
  const directories = validateDirectories(roots.a, roots.b);
  if (typeof markerKey !== 'string' || !markerKey.endsWith('.delete')) throw new Error('Expected a .delete marker path.');
  const targetKey = validateRelativeKey(markerKey.slice(0, -'.delete'.length));
  const paths = [resolveKey(directories.a, targetKey), resolveKey(directories.b, targetKey), resolveKey(directories.a, markerKey), resolveKey(directories.b, markerKey)];
  for (const filename of paths) fs.removeSync(filename);
  return targetKey;
}

/** Validate both trees and metadata before any deletion marker can modify user files. */
function prepareSync(source, destination) {
  const directories = validateDirectories(source, destination);
  for (const root of Object.values(directories)) {
    listEntries(root);
    loadDeletions(root);
    loadCatalog(root);
  }
  return directories;
}

/** Enumerate ordinary sync entries while keeping implementation metadata out of user data. */
function syncEntries(root) {
  return listEntries(root).filter(filename => !STATE_FILES.has(path.relative(root, filename)));
}

/** Apply deletion markers from either root after validating every marker target. */
function cleanMarkers(directories) {
  const markers = new Set();
  for (const root of Object.values(directories)) {
    for (const filename of syncEntries(root)) {
      if (filename.endsWith('.delete')) markers.add(relativeKey(root, filename));
    }
  }
  if (markers.size === 0) return;
  for (const key of markers) {
    validateRelativeKey(key.slice(0, -'.delete'.length));
    for (const root of Object.values(directories)) resolveKey(root, key.slice(0, -'.delete'.length));
  }
  const deletions = mergeDeletionSets(loadDeletions(directories.a), loadDeletions(directories.b));
  for (const marker of markers) deletions.add(attemptDelete(directories, marker));
  for (const root of Object.values(directories)) saveDeletions(root, deletions);
}

/** Process explicit .delete markers without allowing invalid roots or state to mutate files. */
export function clean(source, destination) {
  cleanMarkers(prepareSync(source, destination));
}

/** Propagate only deletions proven by both prior successful catalogs. */
function propagateMissingFiles(directories) {
  const sourceCatalog = loadCatalog(directories.a);
  const destinationCatalog = loadCatalog(directories.b);
  for (const key of sourceCatalog) {
    if (!destinationCatalog.has(key)) continue;
    const sourceFile = resolveKey(directories.a, key);
    const destinationFile = resolveKey(directories.b, key);
    if (fs.existsSync(sourceFile) && fs.existsSync(destinationFile)) continue;
    fs.removeSync(sourceFile);
    fs.removeSync(destinationFile);
  }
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
  const directories = prepareSync(source, destination);
  cleanMarkers(directories);
  propagateMissingFiles(directories);
  const deletions = mergeDeletionSets(loadDeletions(directories.a), loadDeletions(directories.b));
  const files = { a: syncEntries(directories.a), b: syncEntries(directories.b) };
  const conflicts = findConflicts(directories, files);
  copyConflicts(conflicts, directories, deletions);
  copyTo(findNonConflicts(files.a, directories.a, conflicts), directories.a, directories.b, deletions);
  copyTo(findNonConflicts(files.b, directories.b, conflicts), directories.b, directories.a, deletions);
  if (deletions.size > 0) {
    for (const root of Object.values(directories)) saveDeletions(root, deletions);
  }
  saveSharedCatalog(directories);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  program.command('merge <dirA> <dirB>').description('Syncs two directories to have the same contents').action(merge);
  program.parse();
}
