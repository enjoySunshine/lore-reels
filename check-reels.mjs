/**
 * 广播剧分章验收脚本（用 `node check-reels.mjs` 运行）。
 *
 * 在临时目录里复制三份样本后写入章节，再按读回顺序逐章打印标题、起点、终点（秒）。
 * 样本原件不改动；任何验收点失败都会以非零状态码退出。
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFile, updateFile } from './lib/index.js';

const repoRoot = dirname(fileURLToPath(import.meta.url));
const samples = {
  mp3: join(repoRoot, 'test', 'samples', 'mp3', "MusicBrainz - Beth Hart - Sinner's Prayer [id3v2.4].V2.mp3"),
  untitled: join(repoRoot, 'test', 'samples', 'mp3', 'id3v2.4-untitled-chapters.mp3'),
  wav: join(repoRoot, 'test', 'samples', 'wav', 'alaw-extensible.wav'),
  aac: join(repoRoot, 'test', 'samples', 'aac', 'adts-mpeg4.aac')
};

const failures = [];
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) {
    failures.push(`${label}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
  }
}

function printChapters(heading, chapters) {
  console.log(heading);
  if (!chapters) {
    console.log('  （无章节）');
    return;
  }
  for (const chapter of chapters) {
    console.log(`  ${chapter.title}\t${chapter.start}\t${chapter.end}`);
  }
}

async function stage(workdir, relativePath, name) {
  const target = join(workdir, name);
  await writeFile(target, await readFile(relativePath));
  return target;
}

async function main() {
  const workdir = await mkdtemp(join(tmpdir(), 'check-reels-'));
  try {
    // 1. MP3《Sinner's Prayer》：引子 / 主歌 / 尾奏写进 ID3v2.4 文件本身。
    const mp3 = await stage(workdir, samples.mp3, 'sinners-prayer.mp3');
    const mp3Chapters = [
      { title: '引子', start: 0, end: 0.4 },
      { title: '主歌', start: 0.4, end: 1.2 },
      { title: '尾奏', start: 1.2, end: 2.0 }
    ];
    await updateFile(mp3, { chapters: mp3Chapters });
    const mp3Meta = await parseFile(mp3, { includeChapters: true });
    printChapters('MP3 Sinner\'s Prayer：', mp3Meta.common.chapters);
    check('MP3 标题', mp3Meta.common.title, "Sinner's Prayer");
    check('MP3 时长', mp3Meta.format.duration, 2.1681632653061222);
    check('MP3 章节', mp3Meta.common.chapters?.map(({ title, start, end }) => ({ title, start, end })), mp3Chapters);

    // 2. 旧素材：只改专辑，四章内容与录音轨道顺序原样保留（不是时间顺序）。
    const untitled = await stage(workdir, samples.untitled, 'untitled-chapters.mp3');
    const untitledBefore = await parseFile(untitled, { includeChapters: true });
    await updateFile(untitled, { album: '新专辑' });
    const untitledMeta = await parseFile(untitled, { includeChapters: true });
    printChapters('MP3 旧素材（仅改专辑）：', untitledMeta.common.chapters);
    check('旧素材专辑', untitledMeta.common.album, '新专辑');
    check('旧素材标题', untitledMeta.common.title, 'Untitled chapter sample');
    check('旧素材时长', untitledMeta.format.duration, 1.0448979591836736);
    check(
      '旧素材章节顺序',
      untitledMeta.common.chapters?.map(({ title, start, end }) => ({ title, start, end })),
      untitledBefore.common.chapters?.map(({ title, start, end }) => ({ title, start, end }))
    );

    // 3. WAV 短样本：标题「对白」加呼吸 / 脚步两章，编码和时长不变。
    const wav = await stage(workdir, samples.wav, 'dialogue.wav');
    const wavChapters = [
      { title: '呼吸', start: 0, end: 0.05 },
      { title: '脚步', start: 0.05, end: 0.1 }
    ];
    await updateFile(wav, { title: '对白' });
    await updateFile(wav, { chapters: wavChapters });
    const wavMeta = await parseFile(wav, { includeChapters: true, duration: true });
    printChapters('WAV 对白样本：', wavMeta.common.chapters);
    check('WAV 标题', wavMeta.common.title, '对白');
    check('WAV 编码', wavMeta.format.codec, 'ALAW');
    check('WAV 时长', wavMeta.format.duration, 0.1);
    check('WAV 章节', wavMeta.common.chapters?.map(({ title, start, end }) => ({ title, start, end })), wavChapters);

    // 4. ADTS AAC 片头：标签前置，原始 40960 字节整段留在文件尾部。
    const aac = await stage(workdir, samples.aac, 'intro.aac');
    const originalAac = await readFile(aac);
    const aacChapters = [
      { title: '广告', start: 0, end: 0.2 },
      { title: '正片', start: 0.2, end: 0.5 }
    ];
    await updateFile(aac, { title: '片头' });
    await updateFile(aac, { chapters: aacChapters });
    const aacBytes = await readFile(aac);
    const aacMeta = await parseFile(aac, { includeChapters: true });
    printChapters('AAC 片头样本：', aacMeta.common.chapters);
    check('AAC 标题', aacMeta.common.title, '片头');
    check('AAC 编码', aacMeta.format.codec, 'AAC');
    check(
      'AAC 原始 40960 字节保留在文件尾',
      aacBytes.subarray(aacBytes.length - originalAac.length).equals(originalAac),
      true
    );
    check('AAC 章节', aacMeta.common.chapters?.map(({ title, start, end }) => ({ title, start, end })), aacChapters);

    if (failures.length) {
      console.error(`\n验收失败 ${failures.length} 项：`);
      for (const failure of failures) {
        console.error(`- ${failure}`);
      }
      process.exitCode = 1;
    } else {
      console.log('\n全部验收点通过。');
    }
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
