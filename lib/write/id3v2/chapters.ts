import { textEncode } from '@borewit/text-codec';
import { UINT32_BE } from 'token-types';
import type { IChapter } from '../../type.js';
import { InvalidPatchError, UnsupportedFeatureError } from '../core/errors.js';
import type { Frame } from './frames.js';

const maxChapters = 255;
const maxElementIdBytes = 64;
const tocElementId = 'toc';
const latin1 = (value: string): Uint8Array => textEncode(value, 'latin1');
const utf8 = (value: string): Uint8Array => textEncode(value, 'utf-8');

function u32be(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  UINT32_BE.put(bytes, 0, value);
  return bytes;
}

/** ID3v2.4 frame sizes, including embedded chapter sub-frames, are sync-safe. */
function syncSafeU32(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0x0fffffff) {
    throw new InvalidPatchError('ID3 frame size exceeds the sync-safe range');
  }
  return Uint8Array.of((value >>> 21) & 0x7f, (value >>> 14) & 0x7f, (value >>> 7) & 0x7f, value & 0x7f);
}

/** Convert a chapter timestamp to whole ID3 milliseconds using the chapter's timescale. */
function chapterMilliseconds(value: number, timeScale: number, field: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new InvalidPatchError(`Chapter ${field} must be a finite non-negative number`);
  }
  const milliseconds = Math.round((value * 1000) / timeScale);
  if (!Number.isSafeInteger(milliseconds) || milliseconds > 0xffffffff) {
    throw new InvalidPatchError(`Chapter ${field} exceeds the ID3 millisecond range`);
  }
  return milliseconds;
}

/**
 * Build ID3v2.4 chapter frames (CHAP plus an ordered top-level CTOC).
 *
 * CHAP timestamps are milliseconds; start/end byte offsets are unavailable from
 * common chapter metadata, so both are stored as `0xFFFFFFFF`. Chapter titles
 * become embedded TIT2 frames and chapter URLs embedded WXXX frames. The
 * generated CTOC references the chapters in array order, preserving
 * non-chronological chapter order exactly as supplied.
 */
export function makeChapterFrames(chapters: readonly IChapter[]): Frame[] {
  if (!Array.isArray(chapters)) {
    throw new InvalidPatchError('chapters must be an array');
  }
  if (chapters.length === 0) {
    return [];
  }
  if (chapters.length > maxChapters) {
    throw new InvalidPatchError(`ID3 chapter lists support at most ${maxChapters} chapters`);
  }
  const usedIds = new Set<string>();
  const elementIds: string[] = [];
  const frames: Frame[] = [];
  chapters.forEach((chapter, index) => {
    if (typeof chapter !== 'object' || chapter === null || Array.isArray(chapter)) {
      throw new InvalidPatchError('Chapter must be an object');
    }
    if (typeof chapter.title !== 'string') {
      throw new InvalidPatchError('Chapter title must be a string');
    }
    if (chapter.image !== undefined) {
      throw new UnsupportedFeatureError('ID3 chapter pictures are not supported for writing');
    }
    if (
      chapter.url !== undefined &&
      (typeof chapter.url !== 'object' ||
        chapter.url === null ||
        typeof chapter.url.url !== 'string' ||
        (chapter.url.description !== undefined && typeof chapter.url.description !== 'string'))
    ) {
      throw new InvalidPatchError('Chapter url must be an IUrl object with string url and description values');
    }
    const timeScale = chapter.timeScale ?? 1;
    if (!Number.isSafeInteger(timeScale) || timeScale <= 0) {
      throw new InvalidPatchError('Chapter timeScale must be a positive integer');
    }
    const start = chapterMilliseconds(chapter.start, timeScale, 'start');
    const endInput = chapter.end ?? chapter.start;
    const end = chapterMilliseconds(endInput, timeScale, 'end');
    if (end < start) {
      throw new InvalidPatchError('Chapter end must not precede its start');
    }
    let elementId = chapter.id;
    if (elementId === undefined || elementId === '') {
      elementId = `chapter${index + 1}`;
    }
    if (typeof elementId !== 'string' || elementId.includes('\0') || [...elementId].some(c => c.charCodeAt(0) > 255)) {
      throw new InvalidPatchError('Chapter id must be a Latin-1 string without NUL characters');
    }
    if (elementId === tocElementId || elementId.length > maxElementIdBytes || usedIds.has(elementId)) {
      throw new InvalidPatchError(`Duplicate or reserved chapter id: ${elementId}`);
    }
    usedIds.add(elementId);
    elementIds.push(elementId);

    const parts: Uint8Array[] = [latin1(elementId), Uint8Array.of(0), u32be(start), u32be(end)];
    // Start/end byte offsets are unknown.
    parts.push(u32be(0xffffffff), u32be(0xffffffff));
    if (chapter.url !== undefined) {
      if ([...chapter.url.url].some(character => character.charCodeAt(0) > 255) || chapter.url.url.includes('\0')) {
        throw new InvalidPatchError('Chapter URL must be Latin-1 without NUL characters');
      }
      const description = utf8(chapter.url.description ?? '');
      const url = latin1(chapter.url.url);
      const payload = new Uint8Array(1 + description.length + 1 + url.length);
      payload[0] = 3; // UTF-8 text encoding for the description
      payload.set(description, 1);
      payload.set(url, 2 + description.length);
      const wxxx = new Uint8Array(10 + payload.length);
      wxxx.set(latin1('WXXX'), 0);
      wxxx.set(syncSafeU32(payload.length), 4);
      wxxx.set(payload, 10);
      parts.push(wxxx);
    }
    if (chapter.title.length > 0) {
      const title = utf8(chapter.title);
      const payload = new Uint8Array(1 + title.length);
      payload[0] = 3; // UTF-8 text encoding
      payload.set(title, 1);
      const tit2 = new Uint8Array(10 + payload.length);
      tit2.set(latin1('TIT2'), 0);
      tit2.set(syncSafeU32(payload.length), 4);
      tit2.set(payload, 10);
      parts.push(tit2);
    }
    let length = 0;
    for (const part of parts) {
      length += part.length;
    }
    const data = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
      data.set(part, offset);
      offset += part.length;
    }
    frames.push({ id: 'CHAP', flags: 0, data });
  });

  const tocParts: Uint8Array[] = [
    latin1(tocElementId),
    Uint8Array.of(0),
    Uint8Array.of(0x03), // Top-level and ordered table of contents
    Uint8Array.of(elementIds.length)
  ];
  for (const elementId of elementIds) {
    tocParts.push(latin1(elementId), Uint8Array.of(0));
  }
  let tocLength = 0;
  for (const part of tocParts) {
    tocLength += part.length;
  }
  const tocData = new Uint8Array(tocLength);
  let tocOffset = 0;
  for (const part of tocParts) {
    tocData.set(part, tocOffset);
    tocOffset += part.length;
  }
  frames.push({ id: 'CTOC', flags: 0, data: tocData });
  return frames;
}

/** Replace the ID3 chapter frames (CHAP/CTOC), keeping every other frame and its position. */
export function applyChapterFrames(frames: Frame[], chapters: readonly IChapter[] | null | undefined): void {
  if (chapters === undefined) {
    return;
  }
  const replacement = makeChapterFrames(chapters ?? []);
  const retained = frames.filter(frame => frame.id !== 'CHAP' && frame.id !== 'CTOC');
  frames.splice(0, frames.length, ...retained, ...replacement);
}
