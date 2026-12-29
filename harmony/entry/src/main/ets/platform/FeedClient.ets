// SPDX-License-Identifier: GPL-3.0-only

import { url, util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { rcp } from '@kit.RemoteCommunicationKit';
import { ParsedFeed, parseFeed } from '../core/Feeds';
import { ByteBudget, downloadFeed, FeedResponse, MAX_DOCUMENT_BYTES } from '../core/Web';

export function resolveUrl(input: string, base: string): string {
  return (base ? url.URL.parseURL(input, base) : url.URL.parseURL(input)).href;
}

function header(headers: rcp.ResponseHeaders, name: string): string {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) {
      const value = headers[key];
      return typeof value === 'string' ? value : (value?.length === 1 ? value[0] : '');
    }
  }
  return '';
}

async function requestOnce(address: string, remaining: number, budget: ByteBudget): Promise<FeedResponse> {
  const session = rcp.createSession();
  const headers: rcp.RequestHeaders = { 'accept': 'application/atom+xml, application/rss+xml, application/xml, text/xml, */*;q=0.1',
    'accept-encoding': 'identity', 'user-agent': 'ReadYouHarmonyPreview/0.1' };
  const timeout: rcp.Timeout = { connectMs: Math.min(6000, remaining), transferMs: remaining,
    inactivityMs: Math.min(6000, remaining) };
  const transfer: rcp.TransferConfiguration = { autoRedirect: false, timeout: timeout };
  const config: rcp.Configuration = { transfer: transfer, security: { remoteValidation: 'system' } };
  const request = new rcp.Request(address, 'GET', headers, undefined, undefined, undefined, config);
  const data = new Uint8Array(MAX_DOCUMENT_BYTES);
  let bytes = 0;
  let exceeded = false;
  request.destination = (chunk: ArrayBuffer): void => {
    if (exceeded) { return; }
    if (!budget.accept(chunk.byteLength)) {
      exceeded = true;
      try { session.cancel(request); } catch (_) { /* The transfer may already have completed. */ }
      return;
    }
    if (chunk.byteLength > 0) {
      data.set(new Uint8Array(chunk), bytes);
      bytes += chunk.byteLength;
    }
  };
  try {
    let response: rcp.Response;
    try {
      response = await session.fetch(request);
    } catch (error) {
      if (exceeded) { throw new Error('Feed exceeds the 2 MiB download limit.'); }
      if ((error as BusinessError).code === 1007900028) { throw new Error('Feed request timed out.'); }
      throw new Error('Could not reach this source. Check the URL, connection or TLS certificate.');
    }
    if (exceeded) { throw new Error('Feed exceeds the 2 MiB download limit.'); }
    if (response.statusCode !== 200) {
      return { status: response.statusCode, location: header(response.headers, 'location'), text: '' };
    }
    return { status: 200, location: '', text: decodeXmlBytes(data.subarray(0, bytes), header(response.headers, 'content-type')) };
  } finally {
    session.close();
  }
}

export function decodeXmlBytes(data: Uint8Array, contentType: string = ''): string {
  let encoding = /\bcharset\s*=\s*["']?([\w.-]+)/i.exec(contentType)?.[1] ?? '';
  if (data[0] === 0xEF && data[1] === 0xBB && data[2] === 0xBF) { encoding = 'utf-8'; }
  else if (data[0] === 0xFF && data[1] === 0xFE || data[0] === 0x3C && data[1] === 0) { encoding = 'utf-16le'; }
  else if (data[0] === 0xFE && data[1] === 0xFF || data[0] === 0 && data[1] === 0x3C) { encoding = 'utf-16be'; }
  else if (!encoding) {
    let prefix = '';
    for (let i = 0; i < Math.min(256, data.length); i++) { prefix += String.fromCharCode(data[i]); }
    encoding = /^<\?xml\s+[^?]*\bencoding\s*=\s*["']([\w.-]+)["']/i.exec(prefix)?.[1] ?? 'utf-8';
  }
  try {
    return util.TextDecoder.create(encoding, { fatal: true }).decodeToString(data);
  } catch (_) {
    throw new Error('The XML document uses unsupported or invalid text encoding.');
  }
}

export async function fetchFeed(address: string): Promise<ParsedFeed> {
  const document = await downloadFeed(address, resolveUrl, requestOnce);
  return parseFeed(document.text, document.url, resolveUrl);
}
