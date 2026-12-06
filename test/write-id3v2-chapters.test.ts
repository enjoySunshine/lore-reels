import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { textDecode } from '@borewit/text-codec';
import { describe, expect, it } from 'vitest';
import {
  InvalidPatchError,
  parseBuffer,
  parseFile,
  UnsupportedFeatureError,
  updateBuffer,
  updateFile
} from '../lib/index.js';
import type { IChapter } from '../lib/type.js';
import { samplePath } from './helpers/util.js';

const mp3Sample = path.join(samplePath, 'mp3', "MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].V2.mp3");
const untitledSample = path.join(samplePath, 'mp3', 'id3v2.4-untitled-chapters.mp3');
const v23UntitledSample = path.join(samplePath, 'mp3', 'id3v2.3-untitled-chapters.mp3');
const wavSample = path.join(samplePath, 'wav', 'alaw-extensible.wav');
const aacSample = path.join(samplePath, 'aac', 'adts-mpeg4.aac');

const expectedChapters = [
  { title: '引子', start: 0, end: 0.4 },
  { title: '主歌', start: 0.4, end: 1.2 },
  { title: '尾奏', start: 1.2, end: 2.0 }
] satisfies readonly IChapter[];

function chapterView(metadata: Awaited<ReturnType<typeof parseBuffer>>) {
  return metadata.common.chapters?.map(({ id, title, start, end }) => ({ id, title, start, end }));
}

function rawId3Frames(bytes: Uint8Array): { id: string; data: Uint8Array }[] {
  const tagSize = (bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9];
  const body = bytes.subarray(10, 10 + tagSize);
  const frames: { id: string; data: Uint8Array }[] = [];
  let offset = 0;
  while (offset < body.length && body[offset] !== 0) {
    const id = textDecode(body.subarray(offset, offset + 4), 'latin1');
    const size = (body[offset + 4] << 21) | (body[offset + 5] << 14) | (body[offset + 6] << 7) | body[offset + 7];
    frames.push({ id, data: body.subarray(offset + 10, offset + 10 + size) });
    offset += 10 + size;
  }
  return frames;
}

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

const latin1 = (value: string): Uint8Array => Uint8Array.from([...value].map(character => character.charCodeAt(0)));

describe('ID3v2.4 chapter writing', () => {
  it('writes CHAP frames and an ordered CTOC into an MP3 and round-trips title and duration', async () => {
    const input = await readFile(mp3Sample);
    const output = await updateBuffer(input, { chapters: expectedChapters });
    const metadata = await parseBuffer(output, 'audio/mpeg', { includeChapters: true });
    expect(metadata.common.title).toBe("Sinner's Prayer");
    expect(metadata.format.duration).toBe(2.1681632653061222);
    expect(chapterView(metadata)).toEqual([
      { id: 'chapter1', ...expectedChapters[0] },
      { id: 'chapter2', ...expectedChapters[1] },
      { id: 'chapter3', ...expectedChapters[2] }
    ]);

    const frames = rawId3Frames(output);
    const chap = frames.filter(frame => frame.id === 'CHAP');
    expect(chap).toHaveLength(3);
    // CHAP payload: element id, NUL, start/end ms, 0xFFFFFFFF byte offsets, optional TIT2.
    expect(chap[0].data.subarray(0, 25)).toEqual(
      concat(
        latin1('chapter1\0'),
        new Uint8Array([0, 0, 0, 0]),
        new Uint8Array([0, 0, 1, 0x90]),
        new Uint8Array([0xff, 0xff, 0xff, 0xff]),
        new Uint8Array([0xff, 0xff, 0xff, 0xff])
      )
    );
    const toc = frames.filter(frame => frame.id === 'CTOC');
    expect(toc).toHaveLength(1);
    expect(toc[0].data).toEqual(latin1('toc\0\x03\x03chapter1\0chapter2\0chapter3\0'));
  });

  it('keeps non-chapter frames and is idempotent', async () => {
    const input = await readFile(mp3Sample);
    const once = await updateBuffer(input, { title: '保留标题', chapters: expectedChapters });
    const twice = await updateBuffer(once, { chapters: expectedChapters });
    expect(twice).toEqual(once);
    const metadata = await parseBuffer(twice, 'audio/mpeg', { includeChapters: true });
    expect(metadata.common.title).toBe('保留标题');
    expect(chapterView(metadata)?.map(({ title, start, end }) => ({ title, start, end }))).toEqual(expectedChapters);
  });

  it('removes chapters with null or an empty array and keeps other tags', async () => {
    const input = await readFile(mp3Sample);
    const withChapters = await updateBuffer(input, { title: '保留标题', chapters: expectedChapters });
    for (const chapters of [null, []] as const) {
      const output = await updateBuffer(withChapters, { chapters });
      const metadata = await parseBuffer(output, 'audio/mpeg', { includeChapters: true });
      expect(metadata.common.chapters).toBeUndefined();
      expect(metadata.common.title).toBe('保留标题');
      expect(rawId3Frames(output).some(frame => frame.id === 'CHAP' || frame.id === 'CTOC')).toBe(false);
    }
  });

  it('preserves the untitled sample chapter order when only the album changes', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'id3-chapters-'));
    try {
      const file = path.join(directory, 'untitled.mp3');
      await writeFile(file, await readFile(untitledSample));
      const before = (await parseFile(file, { includeChapters: true })).common.chapters;
      await updateFile(file, { album: '新专辑' });
      const after = await parseFile(file, { includeChapters: true });
      expect(after.common.album).toBe('新专辑');
      expect(after.common.title).toBe('Untitled chapter sample');
      expect(after.format.duration).toBe(1.0448979591836736);
      expect(after.common.chapters).toEqual(before);
      expect(chapterView(after)).toEqual([
        { id: 'empty', title: '', start: 0.5, end: 0.7 },
        { id: 'bare', title: '', start: 0, end: 0.2 },
        { id: 'url', title: '', start: 0.25, end: 0.45 },
        { id: 'named', title: 'Named chapter', start: 0.75, end: 0.95 }
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('replaces an existing CTOC order with the supplied array order', async () => {
    const replacement: readonly IChapter[] = [
      { title: '二', start: 0.5, end: 0.7 },
      { title: '一', start: 0, end: 0.2 }
    ];
    const output = await updateBuffer(await readFile(untitledSample), { chapters: replacement });
    const metadata = await parseBuffer(output, 'audio/mpeg', { includeChapters: true });
    expect(metadata.common.chapters?.map(({ title, start }) => ({ title, start }))).toEqual([
      { title: '二', start: 0.5 },
      { title: '一', start: 0 }
    ]);
  });

  it('writes chapters into a WAV ID3 chunk and keeps codec and duration', async () => {
    const wavChapters = [
      { title: '呼吸', start: 0, end: 0.05 },
      { title: '脚步', start: 0.05, end: 0.1 }
    ] satisfies readonly IChapter[];
    const output = await updateBuffer(await readFile(wavSample), { title: '对白', chapters: wavChapters });
    const metadata = await parseBuffer(output, 'audio/wav', { includeChapters: true, duration: true });
    expect(metadata.common.title).toBe('对白');
    expect(metadata.format.codec).toBe('ALAW');
    expect(metadata.format.duration).toBe(0.1);
    expect(chapterView(metadata)?.map(({ title, start, end }) => ({ title, start, end }))).toEqual(wavChapters);
  });

  it('prepends an ID3 tag to a tagless ADTS AAC and leaves all audio bytes at the tail', async () => {
    const input = await readFile(aacSample);
    expect(input).toHaveLength(40960);
    const aacChapters = [
      { title: '广告', start: 0, end: 0.2 },
      { title: '正片', start: 0.2, end: 0.5 }
    ] satisfies readonly IChapter[];
    const output = await updateBuffer(input, { title: '片头', chapters: aacChapters });
    expect(output.length).toBeGreaterThan(input.length);
    expect(output.subarray(output.length - input.length)).toEqual(new Uint8Array(input));
    const metadata = await parseBuffer(output, 'audio/aac', { includeChapters: true });
    expect(metadata.common.title).toBe('片头');
    expect(metadata.format.codec).toBe('AAC');
    expect(chapterView(metadata)?.map(({ title, start, end }) => ({ title, start, end }))).toEqual(aacChapters);
  });

  it('rounds chapter timestamps to whole milliseconds and honours timeScale', async () => {
    const chapters: readonly IChapter[] = [
      { title: 'A', start: 0, end: 0.1235 },
      { title: 'B', start: 1, end: 2, timeScale: 1000 }
    ];
    const output = await updateBuffer(await readFile(mp3Sample), { chapters });
    const metadata = await parseBuffer(output, 'audio/mpeg', { includeChapters: true });
    expect(metadata.common.chapters?.map(({ start, end }) => ({ start, end }))).toEqual([
      { start: 0, end: 0.124 },
      { start: 0.001, end: 0.002 }
    ]);
    // Stored milliseconds: timeScale 1000 converts 1/2 seconds to 1/2 ms.
    const chap = rawId3Frames(output).filter(frame => frame.id === 'CHAP');
    expect(chap[1].data.subarray(9, 17)).toEqual(new Uint8Array([0, 0, 0, 1, 0, 0, 0, 2]));
  });

  it('writes untitled chapters without embedded TIT2 frames', async () => {
    const output = await updateBuffer(await readFile(mp3Sample), {
      chapters: [{ title: '', start: 0, end: 0.5 }]
    });
    const chap = rawId3Frames(output).find(frame => frame.id === 'CHAP');
    expect(chap?.data.length).toBe(25); // element id + NUL + 16 fixed bytes, no TIT2 sub-frame
    const metadata = await parseBuffer(output, 'audio/mpeg', { includeChapters: true });
    expect(metadata.common.chapters?.[0].title).toBe('');
  });

  it('writes chapters while replacing a legacy ID3v2.3 tag', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'id3-replace-chapters-'));
    try {
      const file = path.join(directory, 'legacy.mp3');
      await writeFile(file, await readFile(v23UntitledSample));
      const chapters = [
        { title: '新序', start: 0, end: 0.2 },
        { title: '新章', start: 0.2, end: 0.5 }
      ];
      await updateFile(file, { title: '替换后', chapters }, { replaceId3: true });
      const metadata = await parseFile(file, { includeChapters: true });
      expect(metadata.format.tagTypes).toEqual(['ID3v2.4']);
      expect(metadata.common.title).toBe('替换后');
      expect(chapterView(metadata)?.map(({ title, start, end }) => ({ title, start, end }))).toEqual(chapters);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('writes chapter URLs as embedded WXXX sub-frames and round-trips them', async () => {
    const url = { url: 'https://example.org/chapter', description: 'Chapter link' };
    const output = await updateBuffer(await readFile(untitledSample), {
      chapters: [{ title: '带链接', start: 0, end: 0.2, url }]
    });
    const metadata = await parseBuffer(output, 'audio/mpeg', { includeChapters: true });
    expect(metadata.common.chapters?.[0].url).toEqual(url);
    expect(metadata.common.chapters?.[0].title).toBe('带链接');
  });

  it('encodes long chapter titles with sync-safe embedded frame sizes', async () => {
    const title = '章'.repeat(200); // 600 UTF-8 bytes, above the 127-byte sync-safe boundary
    const output = await updateBuffer(await readFile(mp3Sample), {
      chapters: [{ title, start: 0, end: 0.5 }]
    });
    const metadata = await parseBuffer(output, 'audio/mpeg', { includeChapters: true });
    expect(metadata.common.chapters?.[0].title).toBe(title);
  });

  it('rejects chapter URLs outside Latin-1', async () => {
    const input = await readFile(mp3Sample);
    await expect(
      updateBuffer(input, {
        chapters: [{ title: 'x', start: 0, url: { url: 'https://例.org/路径', description: '' } }]
      })
    ).rejects.toBeInstanceOf(InvalidPatchError);
  });

  it('rejects invalid chapter patches', async () => {
    const input = await readFile(mp3Sample);
    const invalid: readonly (readonly IChapter[] | IChapter[])[] = [
      [{ title: 'x', start: -1 }],
      [{ title: 'x', start: 1, end: 0.5 }],
      [{ title: 'x', start: Number.NaN }],
      [{ title: 'x', start: 0, timeScale: 0 }],
      [
        { title: 'x', start: 0 },
        { title: 'y', start: 1, id: 'chapter1' }
      ]
    ];
    for (const chapters of invalid) {
      await expect(updateBuffer(input, { chapters })).rejects.toBeInstanceOf(InvalidPatchError);
    }
    await expect(
      updateBuffer(input, {
        chapters: [{ title: 'x', start: 0, image: { format: 'image/png', data: new Uint8Array(1) } }]
      })
    ).rejects.toBeInstanceOf(UnsupportedFeatureError);
    await expect(
      updateBuffer(input, {
        chapters: Array.from({ length: 256 }, (_, index) => ({ title: `c${index}`, start: index }))
      })
    ).rejects.toBeInstanceOf(InvalidPatchError);
  });
});
