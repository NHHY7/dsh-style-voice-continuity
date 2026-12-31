import { promises as fs, existsSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  applyChapterFixes,
  buildBaseline,
  buildBrief,
  chapterTag,
  composeOutlineText,
  countChars,
  formatBaselineReport,
  formatCheckReport,
  MAX_BASELINE_CHARS,
  parseChapterFile,
  analyzeChapterText,
  stripBom,
} from './lib/voice-core.js';

export const name = 'dsh-style-voice-continuity';
export const inject = ['tools', 'commands'];

const BASELINE_FILE = '风格基线.md';
const BACKUP_DIR = '.voice-backups';
const OUTPUT_SCHEMA = { type: 'string' };

function renderText(_args, value) {
  return [{ type: 'text', text: String(value ?? '') }];
}

function sessionIds(invocation) {
  const agent = invocation?.agent;
  return {
    sessionId: agent?.session?.id ?? invocation?.session?.id ?? invocation?.sessionId ?? null,
    agentId: agent?.id ?? null,
  };
}

function stateKeys(workspace, invocation) {
  const ids = sessionIds(invocation);
  const keys = [];
  if (ids.sessionId) keys.push(`s:${ids.sessionId}`);
  if (ids.agentId) keys.push(`a:${ids.agentId}`);
  // Workspace is only a last resort when no session/agent identity is available.
  // Otherwise switching one session on would silently switch new sessions on too.
  if (!keys.length && workspace) keys.push(`w:${workspace}`);
  return keys;
}

function resolveWorkspace(ctx, invocation) {
  let directory = null;
  try {
    const service = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : ctx.workingDirectory;
    if (service && typeof service.get === 'function') {
      directory = service.get(invocation?.agent?.session);
    }
  } catch {
    // Fall back to fields carried by the invocation/agent below.
  }
  if (!directory) {
    directory = invocation?.agent?.session?.workingDirectory
      ?? invocation?.agent?.session?.cwd
      ?? invocation?.session?.workingDirectory
      ?? invocation?.session?.cwd
      ?? null;
  }
  if (!directory) {
    throw new Error('无法确定当前会话的工作区。请在一个已打开工作区的 DSH 会话中重试。');
  }
  return path.resolve(directory);
}

function workspaceKey(ctx, invocation) {
  try {
    return resolveWorkspace(ctx, invocation);
  } catch {
    return null;
  }
}

function isVoiceOn(ctx, invocation, state) {
  const keys = stateKeys(workspaceKey(ctx, invocation), invocation);
  for (const key of keys) {
    if (state.has(key)) return state.get(key);
  }
  return false;
}

function setVoiceState(ctx, invocation, state, enabled) {
  const keys = stateKeys(workspaceKey(ctx, invocation), invocation);
  if (!keys.length) throw new Error('无法确定当前会话标识，不能切换文风延续开关。');
  for (const key of keys) state.set(key, enabled);
}

function stateLabel(ctx, invocation, state) {
  return isVoiceOn(ctx, invocation, state) ? '已开启（当前会话）' : '未开启（当前会话默认关闭）';
}

function requireVoiceOn(ctx, invocation, state) {
  if (!isVoiceOn(ctx, invocation, state)) {
    throw new Error('文风延续未开启。请先在当前会话发送 /voice on（关闭发送 /voice off）。');
  }
}

function toPosix(relativePath) {
  return relativePath.split(path.sep).join('/');
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function realWorkspace(workspace) {
  return fs.realpath(workspace);
}

async function readInsideWorkspace(workspace, filePath, label) {
  const root = await realWorkspace(workspace);
  const real = await fs.realpath(filePath);
  if (!isWithin(root, real)) {
    throw new Error(`${label} 指向工作区之外，已拒绝读取。`);
  }
  return fs.readFile(real, 'utf8');
}

async function walkFiles(dir, { skipHidden = true } = {}) {
  const out = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return out;
    throw error;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (skipHidden && entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) out.push(...await walkFiles(full, { skipHidden }));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

async function discoverChapters(workspace) {
  const chaptersDir = path.join(workspace, 'chapters');
  let dirStat;
  try {
    dirStat = await fs.stat(chaptersDir);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new Error('chapters/ 不存在或为空：没有可读取的章节稿件。请先在 chapters/ 下写入章节，再更新风格基线。');
    }
    throw error;
  }
  if (!dirStat.isDirectory()) throw new Error('chapters/ 不是目录，无法读取章节稿件。');
  const files = (await walkFiles(chaptersDir)).filter((file) => parseChapterFile(path.basename(file)) !== null);
  if (!files.length) {
    throw new Error('chapters/ 为空：没有 chNN 章节文件，无法提炼风格基线。未修改 风格基线.md。');
  }
  const chapters = [];
  for (const file of files) {
    const relative = toPosix(path.relative(workspace, file));
    const content = await readInsideWorkspace(workspace, file, relative);
    chapters.push({
      chapterNo: parseChapterFile(path.basename(file)),
      file,
      relative,
      text: stripBom(content),
    });
  }
  chapters.sort((a, b) => a.chapterNo - b.chapterNo || a.relative.localeCompare(b.relative));
  return chapters;
}

async function findChapter(workspace, chapterNo, volume) {
  const chapters = await discoverChapters(workspace);
  let matches = chapters.filter((chapter) => chapter.chapterNo === chapterNo);
  if (volume) {
    const needle = String(volume).toLowerCase();
    matches = matches.filter((chapter) => chapter.relative.toLowerCase().includes(needle));
  }
  if (!matches.length) {
    throw new Error(`chapters/ 中找不到第 ${chapterNo} 章（${chapterTag(chapterNo)}）${volume ? `（卷过滤：${volume}）` : ''}。`);
  }
  if (matches.length > 1) {
    throw new Error(`找到多个 ${chapterTag(chapterNo)} 章节：${matches.map((m) => m.relative).join('、')}。请用 volume 参数指定卷名。`);
  }
  return matches[0];
}

async function discoverOutlineFiles(workspace) {
  const outlineDir = path.join(workspace, '.novel', 'outline');
  const files = (await walkFiles(outlineDir)).filter((file) => file.toLowerCase().endsWith('.md'));
  const out = [];
  for (const file of files) {
    const relay = toPosix(path.relative(workspace, file));
    const content = await readInsideWorkspace(workspace, file, relay);
    out.push({ path: relay, content: stripBom(content) });
  }
  return out;
}

async function contextPackReady(workspace, chapterNo) {
  const file = path.join(workspace, '.novel', 'progress', 'context', `${chapterTag(chapterNo)}-context.md`);
  let stat;
  try {
    stat = await fs.stat(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
  if (!stat.isFile() || stat.size === 0) return false;
  try {
    const root = await realWorkspace(workspace);
    const real = await fs.realpath(file);
    return isWithin(root, real);
  } catch {
    return false;
  }
}

async function atomicWriteUtf8(filePath, content) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const temp = path.join(
    dir,
    `.${base}.voice-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  await fs.writeFile(temp, content, { encoding: 'utf8', flag: 'wx' });
  try {
    await fs.rename(temp, filePath);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

function timestampLabel(date) {
  return date.toISOString().replace(/[:.]/g, '-');
}

async function createBackup(workspace, chapter, originalText) {
  const backupRoot = path.join(workspace, BACKUP_DIR);
  await fs.mkdir(backupRoot, { recursive: true });
  const rootReal = await realWorkspace(workspace);
  const backupReal = await fs.realpath(backupRoot);
  if (!isWithin(rootReal, backupReal)) {
    throw new Error('备份目录 .voice-backups 指向工作区之外，已中止写回，原稿未改。');
  }
  const stamp = timestampLabel(new Date());
  let backupDir = path.join(backupRoot, stamp);
  let suffix = 1;
  while (existsSync(backupDir)) {
    backupDir = path.join(backupRoot, `${stamp}-${suffix}`);
    suffix += 1;
  }
  const backupFile = path.join(backupDir, chapter.relative);
  await fs.mkdir(path.dirname(backupFile), { recursive: true });
  await fs.writeFile(backupFile, originalText, { encoding: 'utf8', flag: 'wx' });
  return {
    file: backupFile,
    label: toPosix(path.relative(workspace, backupFile)),
  };
}

async function updateBaseline(workspace) {
  const chapters = await discoverChapters(workspace);
  const seen = new Map();
  for (const chapter of chapters) {
    if (seen.has(chapter.chapterNo)) {
      throw new Error(`章节号重复：${seen.get(chapter.chapterNo)} 与 ${chapter.relative} 都是 ${chapterTag(chapter.chapterNo)}，无法唯一标注来源。请先整理章节号。`);
    }
    seen.set(chapter.chapterNo, chapter.relative);
  }
  const baseline = buildBaseline(chapters.map(({ chapterNo, text }) => ({ chapterNo, text })));
  if (countChars(baseline) > MAX_BASELINE_CHARS) {
    throw new Error(`风格基线超过 ${MAX_BASELINE_CHARS} 字，未写入。`);
  }
  const file = path.join(workspace, BASELINE_FILE);
  await atomicWriteUtf8(file, baseline);
  return formatBaselineReport({
    text: baseline,
    fileLabel: BASELINE_FILE,
    chapterLabels: chapters.map((chapter) => chapterTag(chapter.chapterNo)),
  });
}

async function prewriteBrief(workspace, chapterNo, volume) {
  if (!(await contextPackReady(workspace, chapterNo))) {
    throw new Error(
      `尚未找到 ${chapterTag(chapterNo)} 的上下文包。请先运行 python3 .novel/scripts/build_context.py --chapter ${chapterNo}，确认生成 .novel/progress/context/${chapterTag(chapterNo)}-context.md 后，再调用写前简报。`,
    );
  }
  const baselineFile = path.join(workspace, BASELINE_FILE);
  let baseline;
  try {
    baseline = await readInsideWorkspace(workspace, baselineFile, BASELINE_FILE);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new Error(`还没有 ${BASELINE_FILE}。请先明确说“更新风格基线”，或手工创建这份文件。`);
    }
    throw error;
  }
  const outlines = await discoverOutlineFiles(workspace);
  const outline = composeOutlineText(outlines, chapterNo);
  const { brief } = buildBrief({
    baseline,
    outline,
    targetLabel: volume ? `${chapterTag(chapterNo)}（${volume}）` : chapterTag(chapterNo),
  });
  return brief;
}

async function checkChapter(workspace, chapterNo, volume, requestedWrite) {
  const chapter = await findChapter(workspace, chapterNo, volume);
  const baselineFile = path.join(workspace, BASELINE_FILE);
  let baseline;
  try {
    baseline = await readInsideWorkspace(workspace, baselineFile, BASELINE_FILE);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new Error(`还没有 ${BASELINE_FILE}。请先明确说“更新风格基线”，或手工创建这份文件。`);
    }
    throw error;
  }
  const original = await readInsideWorkspace(workspace, chapter.file, chapter.relative);
  const analysis = analyzeChapterText(original, baseline);
  let written = false;
  let backupLabel = '';
  if (requestedWrite && analysis.hits.length > 0) {
    const replacement = applyChapterFixes(original, analysis.hits);
    if (replacement !== original) {
      const beforeBackup = await readInsideWorkspace(workspace, chapter.file, chapter.relative);
      if (beforeBackup !== original) {
        throw new Error('原稿在检查期间发生变化，已中止写回且未创建备份。请重新调用 voice_check_chapter。');
      }
      const backup = await createBackup(workspace, chapter, original);
      backupLabel = backup.label;
      const beforeWrite = await readInsideWorkspace(workspace, chapter.file, chapter.relative);
      if (beforeWrite !== original) {
        throw new Error('原稿在备份后发生变化，已中止写回。备份已保留，请手工合并。');
      }
      await atomicWriteUtf8(chapter.file, replacement);
      written = true;
    }
  }
  return {
    report: formatCheckReport({
      fileLabel: chapter.relative,
      state: '已开启（当前会话）',
      analysis,
      requestedWrite,
      written,
      backupLabel,
    }),
    written,
  };
}

function toolText(value) {
  return String(value ?? '');
}

export function apply(ctx) {
  const state = new Map();

  const baselineTool = {
    name: 'voice_update_baseline',
    description:
      '【仅在用户明确说“更新风格基线”或明确要求重写基线时调用】读取当前工作区 chapters/ 下已确认的 chNN 章节稿件，提炼并重写根目录 风格基线.md（≤600字：具体写法、禁语与套话、叙事锚点，每条附来源章节号）。只读本地稿、不上传、不训练模型、不打分。用户未明确要求更新时不要调用，平时只读该文件。',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render: renderText },
    isConcurrencySafe: false,
    execute: async (_args, exec) => {
      requireVoiceOn(ctx, exec, state);
      const workspace = resolveWorkspace(ctx, exec);
      return toolText(await updateBaseline(workspace));
    },
  };

  const briefTool = {
    name: 'voice_prewrite_brief',
    description:
      '写正文前、且 build_context.py 已生成上下文包之后调用：只读根目录 风格基线.md 与 .novel/outline/ 中对应的章节大纲，输出 ≤600 字的写前简报，供注入写作约束。不写正文、不改 .novel/、不上传、不训练模型、不打分。',
    parameters: {
      type: 'object',
      properties: {
        chapter: { type: 'integer', minimum: 1, description: '章节序号，例如 3 对应 ch03。' },
        volume: { type: 'string', description: '可选：卷名过滤（如 vol2），仅在同号章节存在于多个卷时使用。' },
      },
      required: ['chapter'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render: renderText },
    isConcurrencySafe: true,
    execute: async (args, exec) => {
      requireVoiceOn(ctx, exec, state);
      const workspace = resolveWorkspace(ctx, exec);
      return toolText(await prewriteBrief(workspace, args.chapter, args.volume));
    },
  };

  const checkTool = {
    name: 'voice_check_chapter',
    description:
      '写后检查一章正文：按 风格基线.md 的禁语逐句定位，并定位情绪直述、段末升华、否定-修正句子，给出第N句/段落与替换建议。默认只预览；只有显式传 write: true 才先备份原稿到 .voice-backups/ 再写回，未命中段落保持原样。对白内的禁语会提示，但不会自动改写对白。只读本地稿、不上传、不训练模型、不打分。',
    parameters: {
      type: 'object',
      properties: {
        chapter: { type: 'integer', minimum: 1, description: '章节序号，例如 3 对应 ch03。' },
        write: { type: 'boolean', default: false, description: '默认 false=仅预览；只有显式 true 才备份原稿后写回。' },
        volume: { type: 'string', description: '可选：卷名过滤（如 vol2），仅在同号章节存在于多个卷时使用。' },
      },
      required: ['chapter'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render: renderText },
    isConcurrencySafe: false,
    execute: async (args, exec) => {
      requireVoiceOn(ctx, exec, state);
      const workspace = resolveWorkspace(ctx, exec);
      const requestedWrite = args.write === true;
      const result = await checkChapter(workspace, args.chapter, args.volume, requestedWrite);
      return toolText(result.report);
    },
  };

  const voiceCommand = {
    name: 'voice',
    description: '会话级文风延续开关：/voice on 开启，/voice off 关闭，/voice status 查看。默认关闭，仅当前会话生效。',
    input: { hint: 'on | off | status' },
    handler: async (invocation) => {
      const action = String(invocation?.rawInput ?? '').trim().toLowerCase();
      try {
        if (action === 'on') {
          setVoiceState(ctx, invocation, state, true);
          return {
            kind: 'success',
            text: `文风延续已开启（当前会话）。\n生效状态：已开启（当前会话）。\n现在可以调用 voice_prewrite_brief、voice_check_chapter、voice_update_baseline（更新基线仍需你明确要求）。`,
          };
        }
        if (action === 'off') {
          setVoiceState(ctx, invocation, state, false);
          return {
            kind: 'success',
            text: '文风延续已关闭（当前会话）。\n生效状态：未开启（当前会话默认关闭）。',
          };
        }
        if (action === '' || action === 'status') {
          return {
            kind: 'success',
            text: `文风延续生效状态：${stateLabel(ctx, invocation, state)}。\n用法：/voice on｜/voice off｜/voice status`,
          };
        }
        return { kind: 'error', text: '未知的 /voice 参数。用法：/voice on｜/voice off｜/voice status' };
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) };
      }
    },
  };

  ctx.effect(() => ctx.tools.register(baselineTool), 'voice: register baseline tool');
  ctx.effect(() => ctx.tools.register(briefTool), 'voice: register brief tool');
  ctx.effect(() => ctx.tools.register(checkTool), 'voice: register check tool');
  ctx.effect(() => ctx.commands.register(voiceCommand), 'voice: register command');
}
