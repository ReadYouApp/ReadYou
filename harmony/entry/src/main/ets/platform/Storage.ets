// SPDX-License-Identifier: GPL-3.0-only

import { util } from '@kit.ArkTS';
import { common } from '@kit.AbilityKit';
import { fileIo, picker } from '@kit.CoreFileKit';
import { emptyLibrary, ReaderState, restoreLibrary } from '../core/Library';
import { MAX_DOCUMENT_BYTES } from '../core/Web';
import { decodeXmlBytes, resolveUrl } from './FeedClient';

const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const CHUNK_BYTES = 65536;

async function readBounded(path: string, limit: number): Promise<Uint8Array> {
  const file = await fileIo.open(path, fileIo.OpenMode.READ_ONLY);
  try {
    const stat = await fileIo.stat(file.fd);
    if (!stat.isFile() || stat.size < 0 || stat.size > limit) {
      throw new Error('File exceeds the size limit or is not a regular file.');
    }
    const data = new Uint8Array(stat.size);
    const buffer = new ArrayBuffer(Math.min(stat.size + 1, CHUNK_BYTES));
    let offset = 0;
    while (offset < data.length) {
      const length = Math.min(buffer.byteLength, data.length - offset);
      const count = await fileIo.read(file.fd, buffer, { length: length });
      if (count <= 0) { throw new Error('File changed while it was being read.'); }
      data.set(new Uint8Array(buffer, 0, count), offset);
      offset += count;
    }
    if (await fileIo.read(file.fd, buffer, { length: 1 }) !== 0) {
      throw new Error('File changed while it was being read.');
    }
    return data;
  } finally {
    await fileIo.close(file);
  }
}

async function writeBytes(path: string, bytes: Uint8Array, mode: number): Promise<void> {
  const file = await fileIo.open(path, mode);
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const end = Math.min(offset + CHUNK_BYTES, bytes.length);
      const buffer = bytes.slice(offset, end).buffer as ArrayBuffer;
      const count = await fileIo.write(file.fd, buffer);
      if (count <= 0) { throw new Error('Could not write the selected file.'); }
      offset += count;
    }
    await fileIo.fsync(file.fd);
  } finally {
    await fileIo.close(file);
  }
}

export class LibraryStorage {
  private readonly path: string;

  constructor(context: common.UIAbilityContext) {
    this.path = `${context.filesDir}/reader-v1.json`;
  }

  async load(): Promise<ReaderState> {
    if (!await fileIo.access(this.path)) { return emptyLibrary(); }
    const data = await readBounded(this.path, MAX_CACHE_BYTES);
    const json = util.TextDecoder.create('utf-8', { fatal: true }).decodeToString(data);
    return restoreLibrary(json, resolveUrl);
  }

  async save(state: ReaderState): Promise<void> {
    const bytes = util.TextEncoder.create().encodeInto(JSON.stringify(state));
    if (bytes.length > MAX_CACHE_BYTES) { throw new Error('Local cache exceeds its storage limit.'); }
    const temporary = `${this.path}.tmp`;
    await writeBytes(temporary, bytes, fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
    await fileIo.rename(temporary, this.path);
  }
}

export async function chooseOpml(context: common.UIAbilityContext): Promise<string | undefined> {
  const view = new picker.DocumentViewPicker(context);
  const options = new picker.DocumentSelectOptions();
  options.maxSelectNumber = 1;
  options.fileSuffixFilters = ['OPML / XML|.opml,.xml'];
  const selected = await view.select(options);
  return selected.length ? decodeXmlBytes(await readBounded(selected[0], MAX_DOCUMENT_BYTES)) : undefined;
}

export async function saveOpml(context: common.UIAbilityContext, text: string): Promise<boolean> {
  const view = new picker.DocumentViewPicker(context);
  const options = new picker.DocumentSaveOptions();
  options.newFileNames = ['read-you-subscriptions.opml'];
  const selected = await view.save(options);
  if (!selected.length) { return false; }
  await writeBytes(selected[0], util.TextEncoder.create().encodeInto(text),
    fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
  return true;
}
