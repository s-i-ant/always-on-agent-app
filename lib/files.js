import fs from 'node:fs/promises';
import path from 'node:path';

import { WORKSPACE_DIR, UPLOAD_SUBDIR, HIDDEN_ENTRIES } from '../config.js';

/**
 * Resolve a workspace-relative path to an absolute one, refusing anything that
 * escapes the workspace.
 *
 * This is the only guard between a URL parameter and the filesystem, so it
 * resolves first and then checks containment — string-prefix checks on the raw
 * input are defeated by `..` and encodings.
 */
export function resolveInWorkspace(rel) {
  const abs = path.resolve(WORKSPACE_DIR, rel || '.');
  if (abs !== WORKSPACE_DIR && !abs.startsWith(WORKSPACE_DIR + path.sep)) return null;
  // Refuse anything inside a hidden directory, at any depth.
  const relative = path.relative(WORKSPACE_DIR, abs);
  if (relative && relative.split(path.sep).some((seg) => HIDDEN_ENTRIES.has(seg))) return null;
  return abs;
}

export function toWorkspaceRelative(abs) {
  return path.relative(WORKSPACE_DIR, abs);
}

// A real media type matters on iOS: the share sheet picks which apps are
// offered by it, and application/octet-stream produces a useless list.
const DOWNLOAD_TYPES = {
  '.md': 'text/markdown', '.txt': 'text/plain', '.csv': 'text/csv',
  '.json': 'application/json', '.pdf': 'application/pdf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.heic': 'image/heic',
  '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.zip': 'application/zip',
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function contentTypeFor(name) {
  return DOWNLOAD_TYPES[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
}

export async function listDir(rel) {
  const abs = resolveInWorkspace(rel);
  if (!abs) return null;

  let entries;
  try {
    entries = await fs.readdir(abs, { withFileTypes: true });
  } catch {
    return null;
  }

  const out = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(abs, entry.name);
    let stat;
    try {
      stat = await fs.stat(full);
    } catch {
      continue;
    }
    out.push({
      name: entry.name,
      path: toWorkspaceRelative(full),
      isDir: stat.isDirectory(),
      size: stat.isDirectory() ? null : stat.size,
      modified: stat.mtime.toISOString(),
    });
  }

  // Directories first, then alphabetical — how a file browser is expected to read.
  out.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));

  const relPath = toWorkspaceRelative(abs);
  return {
    dir: relPath,
    parent: relPath ? path.dirname(relPath).replace(/^\.$/, '') : null,
    entries: out,
  };
}

export async function statFile(rel) {
  const abs = resolveInWorkspace(rel);
  if (!abs) return null;
  try {
    const stat = await fs.stat(abs);
    if (!stat.isFile()) return null;
    return { abs, size: stat.size, name: path.basename(abs) };
  } catch {
    return null;
  }
}

/** A workspace folder to archive. The workspace root zips under its own name. */
export async function statDir(rel) {
  const abs = resolveInWorkspace(rel);
  if (!abs) return null;
  try {
    if (!(await fs.stat(abs)).isDirectory()) return null;
    return { abs, name: path.basename(abs) };
  } catch {
    return null;
  }
}

/**
 * Strip a client-supplied filename down to something safe to write.
 * Keeps the extension: Claude Code decides how to read a file by it.
 */
function safeName(raw) {
  const base = path.basename(String(raw || 'upload'));
  const printable = [...base]
    .filter((ch) => {
      const code = ch.codePointAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
    .join('');
  const cleaned = printable
    .replace(/[^A-Za-z0-9._ ()-]/g, '_')
    .replace(/^\.+/, '') // no leading dot: never write a hidden file
    .trim();
  const named = cleaned || 'upload';
  return named.length > 120 ? named.slice(-120) : named;
}

export async function saveUpload(rawName, buffer) {
  const dirAbs = resolveInWorkspace(UPLOAD_SUBDIR);
  if (!dirAbs) throw new Error('Upload directory is outside the workspace');
  await fs.mkdir(dirAbs, { recursive: true });

  const name = safeName(rawName);
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length) || 'upload';

  // Never overwrite an existing note or attachment.
  let candidate = name;
  for (let n = 1; n < 500; n++) {
    try {
      await fs.access(path.join(dirAbs, candidate));
      candidate = `${stem}-${n}${ext}`;
    } catch {
      break;
    }
  }

  const abs = path.join(dirAbs, candidate);
  await fs.writeFile(abs, buffer, { flag: 'wx' });
  return { name: candidate, path: toWorkspaceRelative(abs), absolutePath: abs, size: buffer.length };
}
