import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { createDeflateRaw, crc32 } from 'node:zlib';

/**
 * Stream a workspace folder as a zip, using only Node built-ins.
 *
 * A `zip` binary can't be assumed on the host, and a dependency for ~150 lines
 * of a stable format isn't worth carrying. Entries are written with data descriptors (flag bit 3),
 * so each file streams straight through without being buffered to learn its
 * size or CRC first. Plain zip, not ZIP64: the caller's caps keep the archive
 * well under 4 GiB, and `writeZip` refuses to cross it rather than corrupt it.
 */

// Already compressed: deflating these costs CPU and saves nothing.
const STORED = new Set([
  '.zip', '.gz', '.tgz', '.bz2', '.xz', '.zst', '.7z', '.rar',
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.avif',
  '.mp3', '.m4a', '.aac', '.ogg', '.mp4', '.mov', '.m4v', '.webm',
  '.docx', '.xlsx', '.pptx', '.pdf', '.woff', '.woff2',
]);

const FLAG_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const MAX_U32 = 0xffffffff;

export class ZipLimitError extends Error {}

/**
 * Collect everything under `rootAbs` that may be served, enforcing the caps as
 * it goes so a huge tree is refused without walking all of it.
 *
 * Skips dot-entries (as the file browser does, which also covers `.obsidian`,
 * `.git` and `.trash`) and symlinks: following a link could pull in files from
 * outside the workspace, which `resolveInWorkspace` exists to prevent.
 */
export async function collectEntries(rootAbs, { maxBytes, maxEntries }) {
  const prefix = path.basename(rootAbs);
  const entries = [{ name: `${prefix}/`, dir: true, mtime: (await fs.stat(rootAbs)).mtime }];
  let total = 0;

  async function walk(dirAbs, rel) {
    let items;
    try {
      items = await fs.readdir(dirAbs, { withFileTypes: true });
    } catch {
      return; // unreadable directory: leave it out rather than fail the archive
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (item.name.startsWith('.')) continue;
      const abs = path.join(dirAbs, item.name);
      const name = `${rel}/${item.name}`;
      let st;
      try {
        st = await fs.lstat(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        entries.push({ name: `${name}/`, dir: true, mtime: st.mtime });
      } else if (st.isFile()) {
        total += st.size;
        entries.push({ name, abs, dir: false, size: st.size, mtime: st.mtime, mode: st.mode });
      } else {
        continue; // sockets, fifos, devices
      }
      if (entries.length > maxEntries) {
        throw new ZipLimitError(`Folder has more than ${maxEntries.toLocaleString('en-AU')} items — too many to zip.`);
      }
      if (total > maxBytes) {
        throw new ZipLimitError(`Folder is larger than ${Math.round(maxBytes / 1048576)} MB — too big to zip.`);
      }
      if (st.isDirectory()) await walk(abs, name);
    }
  }

  await walk(rootAbs, prefix);
  return { entries, totalBytes: total };
}

/** MS-DOS date and time, in server local time, as zip tools expect. */
function dosDateTime(d) {
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/**
 * Write the archive to `out`, a writable stream. Resolves when the central
 * directory has been written; the caller ends the stream.
 */
export async function writeZip(entries, out) {
  let offset = 0;
  const central = [];

  const write = (buf) => {
    offset += buf.length;
    if (offset > MAX_U32) throw new ZipLimitError('Archive would exceed 4 GiB.');
    if (!out.write(buf)) return new Promise((resolve, reject) => {
      const done = (err) => { out.off('drain', done); out.off('close', closed); err ? reject(err) : resolve(); };
      const closed = () => done(new Error('Client disconnected.'));
      out.once('drain', done);
      out.once('close', closed);
    });
    return null;
  };
  const put = async (buf) => {
    // A phone that gave up mid-download must not keep the walk reading files.
    if (out.destroyed || out.writableEnded) throw new Error('Client disconnected.');
    const p = write(buf);
    if (p) await p;
  };

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const { time, date } = dosDateTime(entry.mtime);
    const headerOffset = offset;

    if (entry.dir) {
      await put(localHeader({ flags: FLAG_UTF8, method: 0, time, date, crc: 0, csize: 0, size: 0, nameBuf }));
      central.push({ nameBuf, flags: FLAG_UTF8, method: 0, time, date, crc: 0, csize: 0, size: 0,
        external: ((0o40755 << 16) | 0x10) >>> 0, headerOffset });
      continue;
    }

    // Opened before the header is written, so a file deleted since the walk is
    // skipped cleanly rather than leaving a half-written entry.
    let fh;
    try {
      fh = await fs.open(entry.abs, 'r');
    } catch {
      continue;
    }
    const method = STORED.has(path.extname(entry.name).toLowerCase()) ? 0 : 8;
    const flags = FLAG_UTF8 | FLAG_DESCRIPTOR;
    await put(localHeader({ flags, method, time, date, crc: 0, csize: 0, size: 0, nameBuf }));

    const acc = { crc: 0, size: 0, csize: 0 };
    const source = fh.createReadStream();
    try {
      if (method === 0) {
        for await (const chunk of source) {
          acc.crc = crc32(chunk, acc.crc);
          acc.size += chunk.length;
          acc.csize += chunk.length;
          await put(chunk);
        }
      } else {
        const deflate = createDeflateRaw();
        pipeline(source, async function* tap(chunks) {
          for await (const chunk of chunks) {
            acc.crc = crc32(chunk, acc.crc);
            acc.size += chunk.length;
            yield chunk;
          }
        }, deflate, () => { /* errors surface through the iteration below */ });
        for await (const chunk of deflate) {
          acc.csize += chunk.length;
          await put(chunk);
        }
      }
    } finally {
      source.destroy();
      await fh.close().catch(() => {});
    }
    if (acc.size > MAX_U32) throw new ZipLimitError(`${entry.name} is larger than 4 GiB.`);

    const desc = Buffer.alloc(16);
    desc.writeUInt32LE(0x08074b50, 0);
    desc.writeUInt32LE(acc.crc >>> 0, 4);
    desc.writeUInt32LE(acc.csize, 8);
    desc.writeUInt32LE(acc.size, 12);
    await put(desc);

    central.push({ nameBuf, flags, method, time, date, crc: acc.crc >>> 0, csize: acc.csize, size: acc.size,
      external: (((entry.mode & 0o777) | 0o100000) << 16) >>> 0, headerOffset });
  }

  const cdStart = offset;
  for (const c of central) await put(centralHeader(c));
  const cdSize = offset - cdStart;

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(cdStart, 16);
  end.writeUInt16LE(0, 20);
  await put(end);
  return { entries: central.length, bytes: offset };
}

function localHeader({ flags, method, time, date, crc, csize, size, nameBuf }) {
  const b = Buffer.alloc(30);
  b.writeUInt32LE(0x04034b50, 0);
  b.writeUInt16LE(20, 4);          // version needed: 2.0 (deflate, folders)
  b.writeUInt16LE(flags, 6);
  b.writeUInt16LE(method, 8);
  b.writeUInt16LE(time, 10);
  b.writeUInt16LE(date, 12);
  b.writeUInt32LE(crc, 14);
  b.writeUInt32LE(csize, 18);
  b.writeUInt32LE(size, 22);
  b.writeUInt16LE(nameBuf.length, 26);
  b.writeUInt16LE(0, 28);
  return Buffer.concat([b, nameBuf]);
}

function centralHeader(c) {
  const b = Buffer.alloc(46);
  b.writeUInt32LE(0x02014b50, 0);
  b.writeUInt16LE((3 << 8) | 20, 4); // made by: Unix, so the mode bits are honoured
  b.writeUInt16LE(20, 6);
  b.writeUInt16LE(c.flags, 8);
  b.writeUInt16LE(c.method, 10);
  b.writeUInt16LE(c.time, 12);
  b.writeUInt16LE(c.date, 14);
  b.writeUInt32LE(c.crc, 16);
  b.writeUInt32LE(c.csize, 20);
  b.writeUInt32LE(c.size, 24);
  b.writeUInt16LE(c.nameBuf.length, 28);
  b.writeUInt16LE(0, 30);          // extra length
  b.writeUInt16LE(0, 32);          // comment length
  b.writeUInt16LE(0, 34);          // disk number
  b.writeUInt16LE(0, 36);          // internal attributes
  b.writeUInt32LE(c.external, 38);
  b.writeUInt32LE(c.headerOffset, 42);
  return Buffer.concat([b, c.nameBuf]);
}
