import { randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'fs-extra';

/** Accept legacy slash-prefixed keys, but reject ambiguous or escaping portable paths. */
export function validateRelativeKey(relativeKey) {
  if (typeof relativeKey !== 'string' || !relativeKey.startsWith('/') || relativeKey.startsWith('//')) {
    throw new Error('State paths must start with one slash relative to the sync root.');
  }
  const segments = relativeKey.slice(1).split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..') || /[\\\0:]/.test(relativeKey)) {
    throw new Error(`Unsafe state path: ${JSON.stringify(relativeKey)}`);
  }
  return relativeKey;
}

/** Resolve a declared root without permitting a symbolic link to redirect writes. */
export function validateDirectory(directory) {
  if (typeof directory !== 'string' || !directory.trim()) {
    throw new TypeError('A nonempty directory path is required.');
  }
  const resolved = path.resolve(directory);
  assertNoSymlinks(resolved, resolved);
  if (!fs.statSync(resolved).isDirectory()) {
    throw new Error(`Not a directory: ${resolved}`);
  }
  return resolved;
}

/** Reject symbolic links from the declared boundary through the target itself. */
export function assertNoSymlinks(filePath, root = path.dirname(filePath)) {
  const resolved = path.resolve(filePath);
  let current = path.resolve(root);
  // System aliases such as macOS /var are outside the declared sync boundary.
  for (const segment of ['', ...path.relative(current, resolved).split(path.sep)]) {
    current = path.join(current, segment);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        throw new Error(`Symbolic links are not supported in sync paths: ${current}`);
      }
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
  }
}

/** Convert an absolute descendant into the portable slash-prefixed state format. */
export function relativeKey(root, filePath) {
  const relative = path.relative(path.resolve(root), path.resolve(filePath));
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error(`Path is outside the sync root: ${filePath}`);
  }
  return validateRelativeKey('/' + relative.split(path.sep).join('/'));
}

/** Resolve validated metadata within its root and forbid symlink traversal before I/O. */
export function resolveKey(root, key) {
  validateRelativeKey(key);
  const resolved = path.join(root, key.slice(1));
  relativeKey(root, resolved);
  assertNoSymlinks(resolved, root);
  return resolved;
}

/** Require independent roots so a sync cannot recursively copy into itself. */
export function validateDirectories(source, destination) {
  const directories = { a: validateDirectory(source), b: validateDirectory(destination) };
  const sourceRoot = fs.realpathSync(directories.a);
  const destinationRoot = fs.realpathSync(directories.b);
  const relative = path.relative(sourceRoot, destinationRoot);
  const reverse = path.relative(destinationRoot, sourceRoot);
  for (const difference of [relative, reverse]) {
    if (!difference || (!difference.startsWith('..' + path.sep) && difference !== '..' && !path.isAbsolute(difference))) {
      throw new Error('Sync roots must be distinct and must not overlap or be nested.');
    }
  }
  return directories;
}

/** Enumerate literal directory names deterministically without following symbolic links. */
export function listEntries(root) {
  const pendingDirectories = [root];
  const entries = [];
  while (pendingDirectories.length > 0) {
    const current = pendingDirectories.pop();
    for (const name of fs.readdirSync(current).sort()) {
      const fullPath = path.join(current, name);
      const statistics = fs.lstatSync(fullPath);
      if (statistics.isSymbolicLink()) throw new Error(`Symbolic links are not supported: ${fullPath}`);
      if (!statistics.isDirectory() && !statistics.isFile()) throw new Error(`Unsupported filesystem entry: ${fullPath}`);
      relativeKey(root, fullPath);
      entries.push(fullPath);
      if (statistics.isDirectory()) pendingDirectories.push(fullPath);
    }
  }
  return entries.sort();
}

/** Replace one destination atomically only after the entire new file is written successfully. */
export function atomicWrite(destination, writeTemporary) {
  assertNoSymlinks(destination);
  fs.ensureDirSync(path.dirname(destination));
  const temporary = path.join(path.dirname(destination), '.two-way-merge-' + randomUUID() + '.tmp');
  try {
    writeTemporary(temporary);
    fs.renameSync(temporary, destination);
  } finally {
    fs.removeSync(temporary);
  }
}
