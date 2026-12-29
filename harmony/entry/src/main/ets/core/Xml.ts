// SPDX-License-Identifier: GPL-3.0-only

import { MAX_DOCUMENT_BYTES } from './Web';

const MAX_DEPTH = 48;
const MAX_ELEMENTS = 30000;
const MAX_ATTRIBUTES = 48;
const XML_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*(?::[A-Za-z_][A-Za-z0-9_.-]*)?/;
const XML_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/;
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

export class XmlNode {
  readonly attrs: Map<string, string> = new Map<string, string>();
  readonly parts: Array<string | XmlNode> = [];
  readonly children: XmlNode[] = [];

  constructor(readonly name: string, private readonly parent: XmlNode | undefined = undefined) {}

  get localName(): string {
    return this.name.slice(this.name.indexOf(':') + 1);
  }

  attr(name: string): string {
    return this.attrs.get(name) ?? '';
  }

  private namespace(prefix: string): string | undefined {
    if (prefix === 'xml') { return XML_NS; }
    const declaration = prefix ? `xmlns:${prefix}` : 'xmlns';
    let current: XmlNode | undefined = this;
    while (current) {
      const bound = current.attrs.get(declaration);
      if (bound !== undefined) { return bound || (prefix ? undefined : ''); }
      current = current.parent;
    }
    return prefix ? undefined : '';
  }

  is(name: string, namespace: string = ''): boolean {
    if (this.localName !== name) { return false; }
    const colon = this.name.indexOf(':');
    return this.namespace(colon < 0 ? '' : this.name.slice(0, colon)) === namespace;
  }

  namespacedAttr(name: string, namespace: string): string {
    let result = '';
    this.attrs.forEach((value: string, qualified: string): void => {
      const colon = qualified.indexOf(':');
      if (colon > 0 && qualified.slice(colon + 1) === name && qualified.slice(0, colon) !== 'xmlns' &&
        this.namespace(qualified.slice(0, colon)) === namespace) { result = value; }
    });
    return result;
  }

  first(name: string, namespace: string = ''): XmlNode | undefined {
    return this.children.find((node: XmlNode): boolean => node.is(name, namespace));
  }
}

function scalar(name: string): string | undefined {
  if (name === 'amp') { return '&'; }
  if (name === 'lt') { return '<'; }
  if (name === 'gt') { return '>'; }
  if (name === 'quot') { return '"'; }
  if (name === 'apos') { return "'"; }
  const numeric = /^#(?:x([0-9a-fA-F]{1,8})|([0-9]{1,10}))$/.exec(name);
  if (!numeric) { return undefined; }
  const code = numeric[1] ? parseInt(numeric[1], 16) : parseInt(numeric[2], 10);
  const valid = code === 0x9 || code === 0xA || code === 0xD ||
    (code >= 0x20 && code <= 0xD7FF) || (code >= 0xE000 && code <= 0xFFFD) ||
    (code >= 0x10000 && code <= 0x10FFFF);
  return valid ? String.fromCodePoint(code) : undefined;
}

function xmlEntities(value: string): string {
  return value.replace(/&([^<&;\s]{1,32};)?/g, (_: string, entity: string | undefined): string => {
    const result = entity ? scalar(entity.slice(0, -1)) : undefined;
    if (result === undefined) {
      throw new Error('Invalid XML entity reference.');
    }
    return result;
  });
}

/** Small bounded XML reader for RSS/Atom and OPML. No DTDs, entity declarations or network I/O. */
export function readXml(input: string): XmlNode {
  if (input.length > MAX_DOCUMENT_BYTES || XML_CONTROL.test(input)) {
    throw new Error('XML document is too large or contains invalid characters.');
  }
  const xml = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const stack: XmlNode[] = [];
  let root: XmlNode | undefined;
  let elements = 0;
  let at = 0;
  while (at < xml.length) {
    const active = stack[stack.length - 1];
    if (xml[at] !== '<') {
      const next = xml.indexOf('<', at);
      const end = next === -1 ? xml.length : next;
      const content = xml.slice(at, end);
      if (active) {
        if (content.includes(']]>')) { throw new Error('Unexpected CDATA terminator.'); }
        active.parts.push(xmlEntities(content));
      } else if (/[^ \t\n]/.test(content)) {
        throw new Error('Unexpected text outside the XML document root.');
      }
      at = end;
      continue;
    }
    if (xml.startsWith('<!--', at)) {
      const end = xml.indexOf('--', at + 4);
      if (end < 0 || !xml.startsWith('-->', end)) { throw new Error('Invalid XML comment.'); }
      at = end + 3;
      continue;
    }
    if (xml.startsWith('<?', at)) {
      const end = xml.indexOf('?>', at + 2);
      if (end < 0) { throw new Error('Unterminated XML processing instruction.'); }
      at = end + 2;
      continue;
    }
    if (xml.startsWith('<![CDATA[', at)) {
      const end = xml.indexOf(']]>', at + 9);
      if (!active || end < 0) { throw new Error('Invalid XML CDATA section.'); }
      active.parts.push(xml.slice(at + 9, end));
      at = end + 3;
      continue;
    }
    if (xml.startsWith('<!', at)) { throw new Error('XML declarations and DTDs are not supported.'); }
    const closing = xml.startsWith('</', at);
    at += closing ? 2 : 1;
    const name = XML_NAME.exec(xml.slice(at, at + 257))?.[0];
    if (!name || name.length > 256) { throw new Error('Invalid XML element name.'); }
    at += name.length;
    if (closing) {
      at = skipSpace(xml, at);
      if (!active || active.name !== name || xml[at] !== '>') {
        throw new Error('Mismatched XML closing tag.');
      }
      stack.pop();
      at++;
      continue;
    }
    if (++elements > MAX_ELEMENTS || stack.length >= MAX_DEPTH) {
      throw new Error('XML document is too complex.');
    }
    const node = new XmlNode(name, active);
    if (active) {
      active.children.push(node);
      active.parts.push(node);
    } else if (root) {
      throw new Error('Multiple XML document roots.');
    } else {
      root = node;
    }
    while (true) {
      const afterNameOrAttribute = at;
      at = skipSpace(xml, at);
      if (xml.startsWith('/>', at)) {
        at += 2;
        break;
      }
      if (xml[at] === '>') {
        stack.push(node);
        at++;
        break;
      }
      const key = XML_NAME.exec(xml.slice(at, at + 257))?.[0];
      if (afterNameOrAttribute === at || !key || key.length > 256 ||
        node.attrs.has(key) || node.attrs.size >= MAX_ATTRIBUTES) {
        throw new Error('Invalid or duplicate XML attribute.');
      }
      at = skipSpace(xml, at + key.length);
      if (xml[at] !== '=') { throw new Error('Invalid XML attribute assignment.'); }
      at = skipSpace(xml, at + 1);
      const quote = xml[at];
      if (quote !== '"' && quote !== "'") { throw new Error('XML attributes must be quoted.'); }
      const end = xml.indexOf(quote, at + 1);
      if (end < 0) { throw new Error('Unterminated XML attribute.'); }
      const raw = xml.slice(at + 1, end);
      if (raw.includes('<')) { throw new Error('Invalid XML attribute value.'); }
      node.attrs.set(key, xmlEntities(raw.replace(/[\t\n]/g, ' ')));
      at = end + 1;
    }
  }
  if (!root || stack.length) { throw new Error('Incomplete XML document.'); }
  return root;
}

function skipSpace(text: string, start: number): number {
  let end = start;
  while (text[end] === ' ' || text[end] === '\n' || text[end] === '\t') { end++; }
  return end;
}

const HIDDEN_ELEMENTS = new Set<string>(['script', 'style', 'iframe', 'object', 'embed', 'audio', 'video',
  'template', 'svg', 'math', 'head']);
const BLOCK_ELEMENTS = new Set<string>(['article', 'blockquote', 'br', 'div', 'h1', 'h2', 'h3', 'h4', 'h5',
  'h6', 'hr', 'li', 'p', 'pre', 'section', 'table', 'tr']);

function collect(node: XmlNode, output: string[], articleMarkup: boolean): void {
  const name = node.localName.toLowerCase();
  if (articleMarkup && HIDDEN_ELEMENTS.has(name)) { return; }
  if (articleMarkup && BLOCK_ELEMENTS.has(name)) { output.push('\n'); }
  for (const part of node.parts) {
    if (typeof part === 'string') { output.push(part); } else { collect(part, output, articleMarkup); }
  }
  if (articleMarkup && BLOCK_ELEMENTS.has(name)) { output.push('\n'); }
}

export function nodeText(node: XmlNode | undefined, articleMarkup: boolean = false): string {
  if (!node) { return ''; }
  const output: string[] = [];
  collect(node, output, articleMarkup);
  return output.join('');
}

export function normalizeText(text: string, limit: number): string {
  const cleaned = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[^\S\n]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (cleaned.length <= limit) { return cleaned; }
  return cleaned.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

/** Presentation only. The result MUST be passed to native Text, never interpreted as HTML. */
export function markupText(html: string): string {
  const output: string[] = [];
  const hidden: string[] = [];
  let at = 0;
  while (at < html.length) {
    const start = html.indexOf('<', at);
    if (start === -1) {
      if (!hidden.length) { output.push(html.slice(at)); }
      break;
    }
    if (!hidden.length) { output.push(html.slice(at, start)); }
    if (html.startsWith('<!--', start)) {
      const end = html.indexOf('-->', start + 4);
      at = end < 0 ? html.length : end + 3;
      continue;
    }
    const closing = html[start + 1] === '/';
    const nameStart = start + (closing ? 2 : 1);
    let i = nameStart;
    if (!/[A-Za-z]/.test(html.charAt(i))) {
      if (!hidden.length) { output.push('<'); }
      at = start + 1;
      continue;
    }
    while (i < html.length && /[\w:-]/.test(html.charAt(i))) { i++; }
    const qualified = i - nameStart <= 64 ? html.slice(nameStart, i).toLowerCase() : '';
    const name = qualified.slice(qualified.lastIndexOf(':') + 1);
    let quote = '';
    for (; i < html.length; i++) {
      const character = html[i];
      if (quote) {
        if (character === quote) { quote = ''; }
      } else if (character === '"' || character === "'") {
        quote = character;
      } else if (character === '<' || character === '>') {
        break;
      }
    }
    if (html[i] !== '>') {
      if (!hidden.length && !HIDDEN_ELEMENTS.has(name)) { output.push(html.slice(start, i)); }
      at = i;
      continue;
    }
    const top = hidden[hidden.length - 1];
    if (closing && name === top) { hidden.pop(); }
    else if (!closing && top !== 'script' && top !== 'style' && HIDDEN_ELEMENTS.has(name) &&
      name !== 'embed' && (html[i - 1] !== '/' || name === 'script' || name === 'style')) {
      hidden.push(name);
    }
    if (!hidden.length && BLOCK_ELEMENTS.has(name)) { output.push('\n'); }
    at = i + 1;
  }
  return output.join('').replace(/&([a-zA-Z0-9#]{1,32});/g, (original: string, entity: string): string => {
    if (entity === 'nbsp') { return ' '; }
    if (entity === 'copy') { return '©'; }
    if (entity === 'mdash') { return '—'; }
    if (entity === 'ndash') { return '–'; }
    if (entity === 'hellip') { return '…'; }
    return scalar(entity) ?? original;
  });
}

export function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
