import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  apply,
  createVoiceState,
  isWithin,
  parseVoiceAction,
  stateKeyFor,
  validateBaselineSections,
  _internals,
} from '../index.js';

const VALID_BASELINE = `# 风格基线

## 具体写法
- 短句推进：一个动作或一个信息就收句。【来源：ch01】

## 禁语与套话
- 仿佛【来源：ch01】
- 轻轻【来源：ch01】

## 叙事锚点
- 第三人称限知：镜头贴着人物的动作与感官走。【来源：ch01】
`;

const ORIGINAL_CHAPTER = '她仿佛很愤怒。\n\n雨停在窗边。\n';
const FIXED_CHAPTER = '她攥紧了拳头。\n\n雨停在窗边。\n';

async function exists(filePath) {
  try {
    await fs.lstat(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function makeWorkspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'style-voice-test-'));
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(path.join(workspace, 'chapters'), { recursive: true });
  await fs.mkdir(path.join(workspace, '.novel', 'outline'), { recursive: true });
  await fs.mkdir(path.join(workspace, '.novel', 'progress', 'context'), { recursive: true });
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  });
  return { root, workspace };
}

async function writeBaseline(workspace, text = VALID_BASELINE) {
  const file = path.join(workspace, '风格基线.md');
  await fs.writeFile(file, text, 'utf8');
  return file;
}

async function writeChapter(workspace, fileName, text) {
  const file = path.join(workspace, 'chapters', fileName);
  await fs.writeFile(file, text, 'utf8');
  return file;
}

async function writeOutlineAndContext(workspace, chapterNo = 1) {
  const tag = `ch${String(chapterNo).padStart(2, '0')}`;
  await fs.writeFile(
    path.join(workspace, '.novel', 'outline', `${tag}-outline.md`),
    `# 第${chapterNo}章 细纲\n她回家取伞，与等在门口的人短暂对峙。收在具体画面上，不总结。\n`,
    'utf8',
  );
  await fs.writeFile(
    path.join(workspace, '.novel', 'progress', 'context', `${tag}-context.md`),
    `# 上下文\n第${chapterNo}章。\n`,
    'utf8',
  );
}

function execFor(workspace, { sessionId = 'S1', agentId = 'A1' } = {}) {
  return {
    agent: {
      id: agentId,
      session: { id: sessionId, workingDirectory: workspace },
    },
  };
}

function createPlugin(workspace, { useService = true, hooks } = {}) {
  const tools = new Map();
  const commands = new Map();
  const disposers = [];
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
        return () => tools.delete(definition.name);
      },
    },
    commands: {
      register(definition) {
        commands.set(definition.name, definition);
        return () => commands.delete(definition.name);
      },
    },
    effect(effect) {
      const dispose = effect();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    get(serviceName) {
      if (useService && serviceName === 'workingDirectory') return { get: () => workspace };
      return undefined;
    },
  };
  apply(ctx, hooks ? { hooks } : undefined);
  return {
    tools,
    commands,
    dispose() {
      for (const dispose of disposers.splice(0)) dispose();
    },
  };
}

async function callTool(env, name, args, exec) {
  const tool = env.tools.get(name);
  assert.ok(tool, `missing tool: ${name}`);
  return tool.execute(args, exec);
}

async function runVoiceCommand(env, invocation) {
  const command = env.commands.get('voice');
  assert.ok(command, 'voice command should be registered');
  return command.handler(invocation);
}

async function enableVoice(env, exec) {
  const result = await runVoiceCommand(env, { rawInput: '/voice on', agent: exec.agent });
  assert.equal(result.kind, 'success');
  assert.match(result.text, /已开启/);
  return result;
}

async function walkFiles(dir) {
  const out = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return out;
    throw error;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walkFiles(full));
    else out.push(full);
  }
  return out.sort();
}

async function removeDirLink(linkPath) {
  try {
    await fs.unlink(linkPath);
    return;
  } catch (error) {
    if (error.code === 'ENOENT') return;
  }
  try {
    await fs.rmdir(linkPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

test('state keys prefer sessionId, then agentId, and are null without either', () => {
  assert.equal(stateKeyFor({ agent: { id: 'A1', session: { id: 'S1' } } }), 's:S1');
  assert.equal(stateKeyFor({ agent: { id: 'A1' } }), 'a:A1');
  assert.equal(stateKeyFor({ agent: {}, session: { id: 'S2' } }), 's:S2');
  assert.equal(stateKeyFor({ agent: {}, sessionId: 'S3' }), 's:S3');
  assert.equal(stateKeyFor({ agent: {} }), null);
  assert.equal(stateKeyFor({}), null);
});

test('in-memory voice state evicts idle entries by TTL and oldest entries by capacity', () => {
  let now = 0;
  const state = createVoiceState({ maxEntries: 2, ttlMs: 100, now: () => now });
  state.enable('s:S1');
  now = 10;
  state.enable('s:S2');
  now = 20;
  state.enable('s:S3');
  assert.equal(state.size, 2);
  assert.equal(state.isOn('s:S1'), false);
  now = 50;
  assert.equal(state.isOn('s:S2'), true);
  now = 60;
  assert.equal(state.isOn('s:S3'), true);
  now = 151;
  assert.equal(state.isOn('s:S2'), false);
  assert.equal(state.isOn('s:S3'), true);
  assert.equal(state.size, 1);
  state.disable('s:S3');
  assert.equal(state.size, 0);
});

test('voice switch is isolated by sessionId and missing identity cannot toggle it', async (t) => {
  const { workspace } = await makeWorkspace(t);
  await writeBaseline(workspace);
  await writeOutlineAndContext(workspace, 1);
  const env = createPlugin(workspace);
  assert.deepEqual([...env.tools.keys()].sort(), [
    'voice_check_chapter',
    'voice_prewrite_brief',
    'voice_update_baseline',
  ]);
  const s1a1 = execFor(workspace, { sessionId: 'S1', agentId: 'A1' });
  const s1a2 = execFor(workspace, { sessionId: 'S1', agentId: 'A2' });
  const s2a1 = execFor(workspace, { sessionId: 'S2', agentId: 'A1' });

  await enableVoice(env, s1a1);
  assert.match(await callTool(env, 'voice_prewrite_brief', { chapter: 1 }, s1a2), /写前简报｜ch01/);
  await assert.rejects(
    () => callTool(env, 'voice_prewrite_brief', { chapter: 1 }, s2a1),
    /文风延续未开启/,
  );

  await enableVoice(env, s2a1);
  assert.match(await callTool(env, 'voice_prewrite_brief', { chapter: 1 }, s2a1), /写前简报｜ch01/);

  let result = await runVoiceCommand(env, { rawInput: '/voice off', agent: s1a1.agent });
  assert.equal(result.kind, 'success');
  assert.match(result.text, /已关闭/);
  await assert.rejects(
    () => callTool(env, 'voice_prewrite_brief', { chapter: 1 }, s1a1),
    /文风延续未开启/,
  );
  await assert.rejects(
    () => callTool(env, 'voice_prewrite_brief', { chapter: 1 }, s1a2),
    /文风延续未开启/,
  );
  await callTool(env, 'voice_prewrite_brief', { chapter: 1 }, s2a1);

  result = await runVoiceCommand(env, { rawInput: '/voice on', agent: {} });
  assert.equal(result.kind, 'error');
  assert.match(result.text, /无法确定当前会话标识/);
  await assert.rejects(
    () => callTool(env, 'voice_prewrite_brief', { chapter: 1 }, { agent: {} }),
    /文风延续未开启/,
  );
});

test('command parser handles plain, prefixed, cased and invocation.args forms', async (t) => {
  const cases = [
    [{ rawInput: 'on' }, 'on'],
    [{ rawInput: '/voice on' }, 'on'],
    [{ rawInput: ' /voice ON ' }, 'on'],
    [{ args: ['on'] }, 'on'],
    [{ args: '/voice off' }, 'off'],
    [{ args: ['/voice', 'STaTUS'] }, 'status'],
    [{ rawInput: '/voice' }, ''],
    [{ args: [], rawInput: '/voice status' }, 'status'],
    [{ args: ['   '], rawInput: '/voice on' }, 'on'],
    [{ rawInput: 'bogus' }, 'bogus'],
  ];
  for (const [input, expected] of cases) assert.equal(parseVoiceAction(input), expected);

  const { workspace } = await makeWorkspace(t);
  await writeBaseline(workspace);
  const env = createPlugin(workspace);
  const exec = execFor(workspace);
  let result = await runVoiceCommand(env, { rawInput: ' /voice ON ', agent: exec.agent });
  assert.equal(result.kind, 'success');
  assert.match(result.text, /已开启（当前会话）/);
  result = await runVoiceCommand(env, { rawInput: 'status', agent: exec.agent });
  assert.equal(result.kind, 'success');
  assert.match(result.text, /已开启（当前会话）/);
  result = await runVoiceCommand(env, { args: ['/voice', 'off'], agent: exec.agent });
  assert.equal(result.kind, 'success');
  assert.match(result.text, /未开启（当前会话默认关闭）/);
  result = await runVoiceCommand(env, { rawInput: '/voice on', agent: exec.agent });
  assert.equal(result.kind, 'success');
  result = await runVoiceCommand(env, { args: ['on'], agent: exec.agent });
  assert.equal(result.kind, 'success');
  assert.match(result.text, /已开启（当前会话）/);
  result = await runVoiceCommand(env, { rawInput: 'bogus', agent: exec.agent });
  assert.equal(result.kind, 'error');
  assert.match(result.text, /未知的 \/voice 参数/);
});

test('isWithin and readInsideWorkspace accept ..foo.md but reject realpath escape', async (t) => {
  const { root, workspace } = await makeWorkspace(t);
  const dotted = path.join(workspace, '..foo.md');
  assert.equal(isWithin(workspace, dotted), true);
  assert.equal(isWithin(workspace, path.join(workspace, '..', 'outside.md')), false);
  await fs.writeFile(dotted, 'inside-dotted-file', 'utf8');
  assert.equal(
    await _internals.readInsideWorkspace(workspace, dotted, '..foo.md'),
    'inside-dotted-file',
  );

  const outsideDir = path.join(root, 'outside-data');
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.writeFile(path.join(outsideDir, 'baseline.md'), 'outside', 'utf8');
  const linkDir = path.join(workspace, 'escape-link');
  await fs.symlink(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    await assert.rejects(
      () => _internals.readInsideWorkspace(workspace, path.join(linkDir, 'baseline.md'), 'linked-baseline'),
      /指向工作区之外，已拒绝读取/,
    );
  } finally {
    await removeDirLink(linkDir);
  }
});

test('prewrite brief requires the context pack and never modifies baseline or novel files', async (t) => {
  const { workspace } = await makeWorkspace(t);
  await writeBaseline(workspace);
  const baselineFile = path.join(workspace, '风格基线.md');
  const env = createPlugin(workspace);
  const exec = execFor(workspace);
  await enableVoice(env, exec);

  await assert.rejects(
    () => callTool(env, 'voice_prewrite_brief', { chapter: 1 }, exec),
    /尚未找到 ch01 的上下文包.*build_context\.py --chapter 1/,
  );
  await writeOutlineAndContext(workspace, 1);
  const outlineFile = path.join(workspace, '.novel', 'outline', 'ch01-outline.md');
  const contextFile = path.join(workspace, '.novel', 'progress', 'context', 'ch01-context.md');
  const before = await Promise.all([fs.readFile(baselineFile, 'utf8'), fs.readFile(outlineFile, 'utf8'), fs.readFile(contextFile, 'utf8')]);
  const brief = await callTool(env, 'voice_prewrite_brief', { chapter: 1 }, exec);
  assert.ok(Array.from(brief).length <= 600);
  assert.match(brief, /^写前简报｜ch01/m);
  assert.match(brief, /【风格基线】/);
  assert.match(brief, /【本章大纲】/);
  assert.match(brief, /第1章 细纲/);
  const after = await Promise.all([fs.readFile(baselineFile, 'utf8'), fs.readFile(outlineFile, 'utf8'), fs.readFile(contextFile, 'utf8')]);
  assert.deepEqual(after, before);
  assert.deepEqual((await fs.readdir(path.join(workspace, 'chapters'))).sort(), []);
});

test('missing required baseline sections produces a clear error and changes nothing', async (t) => {
  assert.throws(
    () => validateBaselineSections('# 风格基线\n'),
    /缺少必需小节：## 具体写法、## 禁语与套话、## 叙事锚点/,
  );
  const { workspace } = await makeWorkspace(t);
  await writeOutlineAndContext(workspace, 1);
  await writeChapter(workspace, 'ch01-雨夜.md', ORIGINAL_CHAPTER);
  const broken = `# 风格基线\n\n## 具体写法\n- 短句推进。【来源：ch01】\n\n## 叙事锚点\n- 第三人称限知。【来源：ch01】\n`;
  await writeBaseline(workspace, broken);
  const env = createPlugin(workspace);
  const exec = execFor(workspace);
  await enableVoice(env, exec);
  const chapterFile = path.join(workspace, 'chapters', 'ch01-雨夜.md');
  const backupRoot = path.join(workspace, '.voice-backups');

  await assert.rejects(
    () => callTool(env, 'voice_prewrite_brief', { chapter: 1 }, exec),
    /缺少必需小节：## 禁语与套话。.*补齐/,
  );
  await assert.rejects(
    () => callTool(env, 'voice_check_chapter', { chapter: 1, write: true }, exec),
    /缺少必需小节：## 禁语与套话。.*补齐/,
  );
  assert.equal(await fs.readFile(chapterFile, 'utf8'), ORIGINAL_CHAPTER);
  assert.equal(await fs.readFile(path.join(workspace, '风格基线.md'), 'utf8'), broken);
  assert.equal(await exists(backupRoot), false);
});

test('check defaults to preview and never modifies draft, baseline or creates backups', async (t) => {
  const { workspace } = await makeWorkspace(t);
  await writeBaseline(workspace);
  const chapterFile = await writeChapter(workspace, 'ch01-雨夜.md', ORIGINAL_CHAPTER);
  const env = createPlugin(workspace);
  const exec = execFor(workspace);
  await enableVoice(env, exec);
  const baselineBefore = await fs.readFile(path.join(workspace, '风格基线.md'), 'utf8');

  for (const args of [{ chapter: 1 }, { chapter: 1, write: false }]) {
    const report = await callTool(env, 'voice_check_chapter', args, exec);
    assert.match(report, /预览（未写回）/);
    assert.match(report, /第1句/);
    assert.match(report, /原句：她仿佛很愤怒。/);
    assert.match(report, /建议：她攥紧了拳头。/);
    assert.match(report, /原稿一个字未改/);
    assert.equal(await fs.readFile(chapterFile, 'utf8'), ORIGINAL_CHAPTER);
    assert.equal(await fs.readFile(path.join(workspace, '风格基线.md'), 'utf8'), baselineBefore);
    assert.equal(await exists(path.join(workspace, '.voice-backups')), false);
  }
});

test('write:true backs up first and rewrites only auto-applicable hit sentences', async (t) => {
  const { workspace } = await makeWorkspace(t);
  await writeBaseline(workspace);
  const chapterFile = await writeChapter(workspace, 'ch01-雨夜.md', ORIGINAL_CHAPTER);
  const env = createPlugin(workspace);
  const exec = execFor(workspace);
  await enableVoice(env, exec);

  const report = await callTool(env, 'voice_check_chapter', { chapter: 1, write: true }, exec);
  assert.match(report, /已先备份原稿：\.voice-backups\//);
  assert.match(report, /已写回：共自动应用 1 句/);
  assert.equal(await fs.readFile(chapterFile, 'utf8'), FIXED_CHAPTER);
  const backupRoot = path.join(workspace, '.voice-backups');
  const backups = await walkFiles(backupRoot);
  assert.equal(backups.length, 1);
  assert.ok(backups[0].endsWith(path.join('chapters', 'ch01-雨夜.md')));
  assert.equal(await fs.readFile(backups[0], 'utf8'), ORIGINAL_CHAPTER);

  const elevationOnly = '雨停了。\n\n他终于明白了。\n';
  const elevationFile = await writeChapter(workspace, 'ch02-留白.md', elevationOnly);
  const elevationReport = await callTool(env, 'voice_check_chapter', { chapter: 2, write: true }, exec);
  assert.match(elevationReport, /删去本句｜需人工确认/);
  assert.match(elevationReport, /未写回：没有可自动应用的替换/);
  assert.equal(await fs.readFile(elevationFile, 'utf8'), elevationOnly);
  assert.equal((await walkFiles(backupRoot)).length, 1);
});

test('a 101-hit chapter shows only 100 hits in the report but write:true applies all 101', async (t) => {
  const { workspace } = await makeWorkspace(t);
  await writeBaseline(workspace);
  const original = `${Array.from({ length: 101 }, () => '她仿佛很愤怒。').join('\n\n')}\n`;
  const chapterFile = await writeChapter(workspace, 'ch01-长章.md', original);
  const env = createPlugin(workspace);
  const exec = execFor(workspace);
  await enableVoice(env, exec);

  const preview = await callTool(env, 'voice_check_chapter', { chapter: 1 }, exec);
  assert.equal((preview.match(/【第\d+句｜/g) ?? []).length, 100);
  assert.match(preview, /仅展示前 100 条；共命中 101 句，未展示 1 句。/);
  assert.match(preview, /预览（未写回）/);
  assert.equal(await fs.readFile(chapterFile, 'utf8'), original);
  assert.equal(await exists(path.join(workspace, '.voice-backups')), false);

  const written = await callTool(env, 'voice_check_chapter', { chapter: 1, write: true }, exec);
  assert.equal((written.match(/【第\d+句｜/g) ?? []).length, 100);
  assert.match(written, /已写回：按全部命中句处理，共自动应用 101 句；报告仅展示前 100 条，未展示 1 句命中。/);
  const expected = `${Array.from({ length: 101 }, () => '她攥紧了拳头。').join('\n\n')}\n`;
  assert.equal(await fs.readFile(chapterFile, 'utf8'), expected);
  const backups = await walkFiles(path.join(workspace, '.voice-backups'));
  assert.equal(backups.length, 1);
  assert.equal(await fs.readFile(backups[0], 'utf8'), original);
});

test('a .voice-backups junction pointing outside is rejected before any external directory is created', async (t) => {
  const { root, workspace } = await makeWorkspace(t);
  await writeBaseline(workspace);
  const chapterFile = await writeChapter(workspace, 'ch01-雨夜.md', ORIGINAL_CHAPTER);
  const outsideDir = path.join(root, 'outside-backups');
  await fs.mkdir(outsideDir, { recursive: true });
  const backupRoot = path.join(workspace, '.voice-backups');
  await fs.symlink(outsideDir, backupRoot, process.platform === 'win32' ? 'junction' : 'dir');
  const env = createPlugin(workspace);
  const exec = execFor(workspace);
  await enableVoice(env, exec);
  try {
    await assert.rejects(
      () => callTool(env, 'voice_check_chapter', { chapter: 1, write: true }, exec),
      /备份目录 \.voice-backups 指向工作区之外，已中止写回，原稿未改/,
    );
    assert.equal(await fs.readFile(chapterFile, 'utf8'), ORIGINAL_CHAPTER);
    assert.deepEqual(await fs.readdir(outsideDir), []);
  } finally {
    await removeDirLink(backupRoot);
  }
});

test('write aborts without backup when the draft changes during analysis', async (t) => {
  const { workspace } = await makeWorkspace(t);
  await writeBaseline(workspace);
  const chapterFile = await writeChapter(workspace, 'ch01-雨夜.md', ORIGINAL_CHAPTER);
  const changed = '她仿佛很愤怒。\n\n检查期间被改写。\n';
  const env = createPlugin(workspace, {
    hooks: {
      async afterAnalyze({ file }) {
        await fs.writeFile(file, changed, 'utf8');
      },
    },
  });
  const exec = execFor(workspace);
  await enableVoice(env, exec);
  await assert.rejects(
    () => callTool(env, 'voice_check_chapter', { chapter: 1, write: true }, exec),
    /原稿在检查期间发生变化，已中止写回且未创建备份/,
  );
  assert.equal(await fs.readFile(chapterFile, 'utf8'), changed);
  assert.equal(await exists(path.join(workspace, '.voice-backups')), false);
});

test('write aborts without overwriting when the draft changes after backup, and keeps the backup', async (t) => {
  const { workspace } = await makeWorkspace(t);
  await writeBaseline(workspace);
  const chapterFile = await writeChapter(workspace, 'ch01-雨夜.md', ORIGINAL_CHAPTER);
  const changed = '她仿佛很愤怒。\n\n备份后被改写。\n';
  const env = createPlugin(workspace, {
    hooks: {
      async afterBackup({ file }) {
        await fs.writeFile(file, changed, 'utf8');
      },
    },
  });
  const exec = execFor(workspace);
  await enableVoice(env, exec);
  await assert.rejects(
    () => callTool(env, 'voice_check_chapter', { chapter: 1, write: true }, exec),
    /原稿在备份后发生变化，已中止写回。备份已保留，请手工合并/,
  );
  assert.equal(await fs.readFile(chapterFile, 'utf8'), changed);
  const backups = await walkFiles(path.join(workspace, '.voice-backups'));
  assert.equal(backups.length, 1);
  assert.equal(await fs.readFile(backups[0], 'utf8'), ORIGINAL_CHAPTER);
});

test('dialogue-only banned hits are reported but never rewritten; narration in another chapter can be', async (t) => {
  const { workspace } = await makeWorkspace(t);
  await writeBaseline(workspace);
  const dialogueOnly = '“你别轻轻带过，我只听实话。”\n\n雨还在下。\n';
  const dialogueFile = await writeChapter(workspace, 'ch01-对白.md', dialogueOnly);
  const env = createPlugin(workspace);
  const exec = execFor(workspace);
  await enableVoice(env, exec);

  const dialogueReport = await callTool(env, 'voice_check_chapter', { chapter: 1, write: true }, exec);
  assert.match(dialogueReport, /仅提示，不改写对白/);
  assert.match(dialogueReport, /未写回：没有可自动应用的替换/);
  assert.equal(await fs.readFile(dialogueFile, 'utf8'), dialogueOnly);
  assert.equal(await exists(path.join(workspace, '.voice-backups')), false);

  const mixed = '她仿佛没听见，只说：“你别轻轻带过。”\n';
  const mixedFile = await writeChapter(workspace, 'ch02-混合.md', mixed);
  const mixedReport = await callTool(env, 'voice_check_chapter', { chapter: 2, write: true }, exec);
  assert.match(mixedReport, /已写回：共自动应用 1 句/);
  assert.equal(await fs.readFile(mixedFile, 'utf8'), '她没听见，只说：“你别轻轻带过。”\n');
  const backups = await walkFiles(path.join(workspace, '.voice-backups'));
  assert.equal(backups.length, 1);
  assert.equal(await fs.readFile(backups[0], 'utf8'), mixed);
});

test('write:true preserves BOM, CRLF, frontmatter and every untouched line', async (t) => {
  const { workspace } = await makeWorkspace(t);
  await writeBaseline(workspace);
  const original = '\uFEFF---\r\ntitle: x\r\n---\r\n第一段照抄。\r\n\r\n她仿佛很愤怒。她很好。\r\n\r\n未命中的段落保持原样。\r\n';
  const expected = '\uFEFF---\r\ntitle: x\r\n---\r\n第一段照抄。\r\n\r\n她攥紧了拳头。她很好。\r\n\r\n未命中的段落保持原样。\r\n';
  const chapterFile = await writeChapter(workspace, 'ch01-原样.md', original);
  const env = createPlugin(workspace);
  const exec = execFor(workspace);
  await enableVoice(env, exec);

  const report = await callTool(env, 'voice_check_chapter', { chapter: 1, write: true }, exec);
  assert.match(report, /已写回：共自动应用 1 句/);
  const after = await fs.readFile(chapterFile, 'utf8');
  assert.equal(after, expected);
  assert.ok(after.startsWith('\uFEFF'));
  assert.equal(after.replace(/\r\n/g, '').includes('\n'), false);
  const linesBefore = original.split(/(?<=\n)/);
  const linesAfter = after.split(/(?<=\n)/);
  assert.equal(linesBefore.length, linesAfter.length);
  for (const index of [0, 1, 2, 3, 4, 6, 7]) assert.equal(linesBefore[index], linesAfter[index]);
  const backups = await walkFiles(path.join(workspace, '.voice-backups'));
  assert.equal(backups.length, 1);
  assert.equal(await fs.readFile(backups[0], 'utf8'), original);
});

test('same-line multiple hits are applied from the end without corrupting the first hit', async (t) => {
  const { workspace } = await makeWorkspace(t);
  await writeBaseline(workspace);
  const original = '她仿佛很愤怒。她心里很难过。\n';
  const expected = '她攥紧了拳头。她喉咙发紧。\n';
  const chapterFile = await writeChapter(workspace, 'ch01-同句.md', original);
  const env = createPlugin(workspace);
  const exec = execFor(workspace);
  await enableVoice(env, exec);

  const report = await callTool(env, 'voice_check_chapter', { chapter: 1, write: true }, exec);
  assert.match(report, /已写回：共自动应用 2 句/);
  assert.equal(await fs.readFile(chapterFile, 'utf8'), expected);
  const backups = await walkFiles(path.join(workspace, '.voice-backups'));
  assert.equal(backups.length, 1);
  assert.equal(await fs.readFile(backups[0], 'utf8'), original);
});

test('concurrent write:true calls are serialized to one backup and one rewrite', async (t) => {
  const { workspace } = await makeWorkspace(t);
  await writeBaseline(workspace);
  const chapterFile = await writeChapter(workspace, 'ch01-雨夜.md', ORIGINAL_CHAPTER);
  const env = createPlugin(workspace);
  const exec = execFor(workspace);
  await enableVoice(env, exec);

  const results = await Promise.all([
    callTool(env, 'voice_check_chapter', { chapter: 1, write: true }, exec),
    callTool(env, 'voice_check_chapter', { chapter: 1, write: true }, exec),
  ]);
  assert.equal(results.filter((report) => /已写回：共自动应用 1 句/.test(report)).length, 1, results.join('\n=====\n'));
  assert.equal(results.filter((report) => /未命中：没有需要定位或改写的句子/.test(report)).length, 1, results.join('\n=====\n'));
  assert.equal(await fs.readFile(chapterFile, 'utf8'), FIXED_CHAPTER);
  const backups = await walkFiles(path.join(workspace, '.voice-backups'));
  assert.equal(backups.length, 1);
  assert.equal(await fs.readFile(backups[0], 'utf8'), ORIGINAL_CHAPTER);
});

test('tool execution falls back to the invocation session workspace without the directory service', async (t) => {
  const { workspace } = await makeWorkspace(t);
  await writeBaseline(workspace);
  await writeChapter(workspace, 'ch01-雨夜.md', ORIGINAL_CHAPTER);
  const env = createPlugin(workspace, { useService: false });
  const exec = execFor(workspace);
  await enableVoice(env, exec);
  const report = await callTool(env, 'voice_check_chapter', { chapter: 1 }, exec);
  assert.match(report, /预览（未写回）/);
  assert.match(report, /检查章节：chapters\/ch01-雨夜\.md/);
  assert.equal(await fs.readFile(path.join(workspace, 'chapters', 'ch01-雨夜.md'), 'utf8'), ORIGINAL_CHAPTER);
});
