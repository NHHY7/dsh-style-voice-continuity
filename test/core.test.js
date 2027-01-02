import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeChapterText,
  applyChapterFixes,
  buildBaseline,
  buildBrief,
  countChars,
  extractBannedTerms,
  findEmotionMatches,
  findElevationMatches,
  findNegations,
  findOutlinesForChapter,
  formatCheckReport,
  MAX_REPORT_HITS,
  maskDialogue,
  parseChapterFile,
  parseProseLines,
  tokenizeSentences,
} from '../lib/voice-core.js';

const baseline = `# 风格基线

## 具体写法
- 短句推进：示例。【来源：ch01】

## 禁语与套话
- 仿佛【来源：ch01】
- 不禁【来源：ch01】

## 叙事锚点
- 第三人称限知：示例。【来源：ch01】
`;

function hitsFor(text, base = baseline) {
  return analyzeChapterText(text, base).hits;
}

test('parses chapter file names and prose lines', () => {
  assert.equal(parseChapterFile('ch03-雨夜.md'), 3);
  assert.equal(parseChapterFile('CH12.md'), 12);
  assert.equal(parseChapterFile('notes.md'), null);
  assert.equal(parseChapterFile('chapter03.md'), null);
  const doc = parseProseLines(`\uFEFF---
title: 测试
---
# 标题

他关上门。

<!-- 注释
多行不读 -->
\`\`\`
他仿佛在代码块里。
\`\`\`

“你好。”她说。
`);
  assert.equal(doc.prose.length, 2);
  assert.equal(doc.prose[0].paragraphNo, 1);
  assert.equal(doc.prose[1].paragraphNo, 2);
  assert.equal(doc.prose[1].content, '“你好。”她说。');
});

test('tokenizes sentences while keeping offsets and dialogue quotes intact', () => {
  const line = '“你好！”她说，“再见。”然后转身走了。';
  const segments = tokenizeSentences(line);
  assert.deepEqual(segments.map((s) => s.text), ['“你好！”', '她说，“再见。”', '然后转身走了。']);
  for (const segment of segments) assert.equal(line.slice(segment.start, segment.end), segment.text);
});

test('masks dialogue and detects direct emotion only in narration', () => {
  assert.equal(findEmotionMatches('“我真的很生气！”她喊道。').length, 0);
  assert.ok(findEmotionMatches('他感到很难过。').length > 0);
  assert.ok(findEmotionMatches('她心中一阵悲伤。').length > 0);
  assert.ok(findEmotionMatches('他的手很冷，指尖发凉。').length === 0);
  assert.equal(maskDialogue('“你好”他说'), '\u0000\u0000\u0000\u0000他说');
});

test('detects and rewrites negation-correction sentences', () => {
  assert.ok(findNegations('他并不是不想说，而是不能说。').length > 0);
  assert.equal(findNegations('他是不是不想说？').length, 0);
  const hits = hitsFor('他不是害怕，而是愤怒。');
  assert.equal(hits.length, 1);
  assert.match(hits[0].categories.join('|'), /否定-修正/);
  assert.equal(hits[0].suggestion, '他攥紧了拳头。');
  const second = hitsFor('他之所以沉默，是因为不能说。');
  assert.equal(second.length, 0);
});

test('banned terms are located, emotions are replaced, and suggestions are previewable', () => {
  const hits = hitsFor('他仿佛很愤怒。');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].sentenceNo, 1);
  assert.equal(hits[0].paragraphNo, 1);
  assert.ok(hits[0].categories.some((c) => c.startsWith('禁语')));
  assert.ok(hits[0].categories.includes('情绪直述'));
  assert.equal(hits[0].suggestion, '他攥紧了拳头。');
  const report = formatCheckReport({
    fileLabel: 'chapters/ch01-test.md',
    state: '已开启（当前会话）',
    analysis: { ...analyzeChapterText('他仿佛很愤怒。', baseline) },
    requestedWrite: false,
    written: false,
    backupLabel: '',
  });
  assert.match(report, /预览（未写回）/);
  assert.match(report, /第1句/);
  assert.match(report, /原句：他仿佛很愤怒。/);
  assert.match(report, /原稿一个字未改/);
});

test('paragraph-end elevation is flagged and trimmed only at paragraph ends', () => {
  const text = '他关上门，仿佛整个世界都安静了。\n\n仿佛整个世界都安静了，然后他走了。雨还没停。';
  const hits = hitsFor(text);
  assert.equal(hits.length, 2);
  assert.deepEqual(hits.map((h) => h.suggestion), ['他关上门。', '整个世界都安静了，然后他走了。']);
  assert.ok(hits[0].categories.includes('段末升华'));
  assert.ok(!hits[1].categories.includes('段末升华'));
  const elevationOnly = hitsFor('他关上门。仿佛整个世界都安静了。');
  assert.equal(elevationOnly.length, 1);
  assert.ok(elevationOnly[0].categories.includes('段末升华'));
  assert.equal(elevationOnly[0].suggestion, '');
  const mid = hitsFor('他关上门，仿佛整个世界都安静了，然后他走了。');
  assert.equal(mid.length, 1);
  assert.deepEqual(mid[0].categories, ['禁语（仿佛）']);
  assert.equal(mid[0].suggestion, '他关上门，整个世界都安静了，然后他走了。');
  const closing = hitsFor('雨停了。\n\n她终于明白，有些话堵在嘴里，比说出来更重。');
  assert.equal(closing.length, 1);
  assert.ok(closing[0].categories.includes('段末升华'));
  assert.equal(closing[0].suggestion, '有些话堵在嘴里，比说出来更重。');
});

test('banned words inside dialogue are reported but never auto-rewritten', () => {
  const gentleBaseline = baseline.replace('## 禁语与套话\n', '## 禁语与套话\n- 轻轻【来源：ch01】\n');
  const dialogueOnly = hitsFor('“你别轻轻带过，我只听实话。”', gentleBaseline);
  assert.equal(dialogueOnly.length, 1);
  assert.ok(dialogueOnly[0].categories.some((c) => c.startsWith('禁语')));
  assert.equal(dialogueOnly[0].suggestion, '');
  assert.equal(dialogueOnly[0].dialogueProtected, true);
  const report = formatCheckReport({
    fileLabel: 'chapters/ch01-test.md',
    state: '已开启（当前会话）',
    analysis: { ...analyzeChapterText('“你别轻轻带过，我只听实话。”', gentleBaseline) },
    requestedWrite: false,
    written: false,
    backupLabel: '',
  });
  assert.match(report, /仅提示，不改写对白/);
  const mixed = hitsFor('她仿佛没听见，只说：“你别轻轻带过。”', gentleBaseline);
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].suggestion, '她没听见，只说：“你别轻轻带过。”');
  assert.equal(mixed[0].dialogueProtected, false);
});

test('applyChapterFixes changes only hit sentences and preserves untouched lines, CRLF, BOM', () => {
  const original = '\uFEFF---\r\ntitle: x\r\n---\r\n第一段照抄。\r\n\r\n他仿佛很愤怒。她很好。\r\n\r\n未命中的段落保持原样。\r\n';
  const analysis = analyzeChapterText(original, baseline);
  const fixed = applyChapterFixes(original, analysis.hits);
  assert.ok(fixed.startsWith('\uFEFF'));
  assert.equal(fixed, '\uFEFF---\r\ntitle: x\r\n---\r\n第一段照抄。\r\n\r\n他攥紧了拳头。她很好。\r\n\r\n未命中的段落保持原样。\r\n');
  const linesBefore = original.split(/(?<=\n)/);
  const linesAfter = fixed.split(/(?<=\n)/);
  assert.equal(linesBefore.length, linesAfter.length);
  for (const index of [0, 1, 2, 3, 4, 6, 7]) assert.equal(linesBefore[index], linesAfter[index]);
});

test('clean chapters produce no hits', () => {
  const clean = '雨落在窗台上。\n\n他把伞靠在门边，伸手抖了抖袖口的水。\n\n“进来吧。”他说，“外面风大。”\n';
  assert.equal(hitsFor(clean).length, 0);
});

test('builds an editable baseline within limits with sourced rules, bans and one anchor', () => {
  const chapters = [
    {
      chapterNo: 1,
      text: `他推开门，站在门口。“你来晚了。”他说。她没有回头，把杯子放回桌上，发出一声轻响。窗外的雨打在玻璃上。他仿佛没听见，低头看了看鞋尖。\n\n“路上堵车。”他说。她笑了一下，伸手把灯调亮，光线落在桌角。他把外套搭在椅背上，坐下，又站起来，走到窗边。\n\n他没有再说话。雨声填满了屋子。她伸手关掉收音机，回头看他。`,
    },
    {
      chapterNo: 2,
      text: `“这个不用你管。”她把文件合上，推到桌边。他伸手按住，指尖停了一瞬。“我只是来拿钥匙。”他说。她低头拉开抽屉，把钥匙放在桌面上。\n\n他拿起钥匙，转身走向门口，脚步又停住。走廊的灯亮着，风从门缝里钻进来。她站在原处，手还扶着抽屉边缘。\n\n“路上小心。”她说。他点了点头，推门出去。她坐回椅子，伸手把文件翻开。`,
    },
    {
      chapterNo: 3,
      text: `雨下了一夜。她靠在窗边，看着楼下的路灯，手里握着手机。屏幕亮了一下，又暗下去。她没有点开，把手机放进口袋，转身去烧水。\n\n水开的时候，他才推门进来。“伞呢？”她问。他把湿透的伞放在门口，低头拧了拧衣角。“落在车上了。”他说。\n\n她把热水倒进杯子，推到他面前。他接过去，双手捧着，坐在桌边。窗外的雨声慢慢低了下去。`,
    },
  ];
  const markdown = buildBaseline(chapters);
  assert.ok(countChars(markdown) <= 600, `baseline is ${countChars(markdown)} chars`);
  assert.match(markdown, /^# 风格基线\n/);
  const rules = markdown.split('## 具体写法')[1].split('## 禁语与套话')[0];
  const ruleLines = rules.split('\n').filter((line) => /^\s*-\s+/.test(line));
  assert.ok(ruleLines.length >= 3 && ruleLines.length <= 5, `rules=${ruleLines.length}`);
  for (const line of ruleLines) assert.match(line, /【来源：ch\d+】/);
  const banned = extractBannedTerms(markdown);
  assert.ok(banned.length <= 8);
  for (const line of markdown.split('## 禁语与套话')[1].split('## 叙事锚点')[0].split('\n').filter((l) => /^\s*-\s+/.test(l))) {
    assert.match(line, /【来源：ch\d+】/);
  }
  const anchors = markdown.split('## 叙事锚点')[1].split('\n').filter((line) => /^\s*-\s+/.test(line));
  assert.equal(anchors.length, 1);
  assert.match(anchors[0], /第三人称限知/);
  assert.match(anchors[0], /【来源：ch\d+】/);
});

test('baseline falls back to fewer rules/bans rather than exceeding 600 chars', () => {
  const longName = '这是一个非常非常长的章节文件名用于测试字数压缩是否可靠';
  const chapters = Array.from({ length: 10 }, (_, i) => ({
    chapterNo: i + 1,
    text: `他仿佛很难过，嘴角微微上扬，又不禁叹了口气。她开心地笑了。他心中一阵悲伤。\n\n${longName}。他关上门，仿佛整个世界都安静了。\n\n雨停了。`,
  }));
  const markdown = buildBaseline(chapters);
  assert.ok(countChars(markdown) <= 600);
  assert.equal(extractBannedTerms(markdown).length <= 8, true);
});

test('selects outlines by chapter mention and falls back to global outlines', () => {
  const files = [
    { path: '.novel/outline/总纲.md', content: '整体故事走向。' },
    { path: '.novel/outline/第3章-大纲.md', content: '第三章细纲。' },
    { path: '.novel/outline/ch04.md', content: '第四章细纲。' },
  ];
  assert.deepEqual(findOutlinesForChapter(files, 3).map((f) => f.path), ['.novel/outline/第3章-大纲.md']);
  assert.deepEqual(findOutlinesForChapter(files, 9).map((f) => f.path), ['.novel/outline/总纲.md']);
});

test('brief stays within 600 characters and reports truncation', () => {
  const longBaseline = `# 风格基线\n${'规则内容'.repeat(200)}`;
  const longOutline = `大纲${'冲突与动作'.repeat(200)}`;
  const result = buildBrief({ baseline: longBaseline, outline: longOutline, targetLabel: 'ch03' });
  assert.ok(result.chars <= 600, `brief=${result.chars}`);
  assert.equal(countChars(result.brief), result.chars);
  assert.ok(result.truncated.baseline);
  assert.ok(result.truncated.outline);
  const short = buildBrief({ baseline: '## 禁语与套话\n- 仿佛【来源：ch01】', outline: '本章：他回家。', targetLabel: 'ch03' });
  assert.match(short.brief, /写前简报｜ch03/);
  assert.match(short.brief, /【风格基线】/);
  assert.match(short.brief, /本章：他回家。/);
  assert.equal(short.truncated.baseline, false);
  assert.equal(short.truncated.outline, false);
});

test('first-person anchor is chosen when the narration is dominated by 我', () => {
  const chapters = [{ chapterNo: 1, text: '我推开门。我看见桌上的杯子。我伸手拿起来。我转身问：“谁放的？”我说完，把杯子放下。我靠在门边。' }];
  const markdown = buildBaseline(chapters);
  assert.match(markdown, /第一人称限知/);
});

test('person anchor ignores pronoun characters inside compounds', () => {
  const first = [{
    chapterNo: 1,
    text: `我推开门。${'我看向其他屋子，其它声音都停了。'.repeat(6)}`,
  }];
  const firstMarkdown = buildBaseline(first);
  assert.match(firstMarkdown, /第一人称限知/);
  assert.doesNotMatch(firstMarkdown, /第三人称限知/);

  const third = [{
    chapterNo: 1,
    text: `他推开门。${'我们站在门外，其他人都没说话，其它声音也停了。'.repeat(6)}`,
  }];
  const thirdMarkdown = buildBaseline(third);
  assert.match(thirdMarkdown, /第三人称限知/);
  assert.doesNotMatch(thirdMarkdown, /第一人称限知/);
});

test('banned terms are counted from narration, not dialogue, headings, code or comments', () => {
  const clean = '他转身，走到门边，把伞放下。雨声很密，落在窗台上。她站在门口，看着他的背影。他走到桌边，把杯子拿起，又放回原处。她低头，把书合上，推到一边。';
  const dialogueOnly = `${clean}\n\n“仿佛。”\n\n“仿佛。”\n\n“仿佛。”\n\n“仿佛。”\n`;
  assert.ok(!extractBannedTerms(buildBaseline([{ chapterNo: 1, text: dialogueOnly }])).includes('仿佛'));

  const narration = `${clean}\n\n他仿佛转身。\n`;
  assert.ok(extractBannedTerms(buildBaseline([{ chapterNo: 1, text: narration }])).includes('仿佛'));

  const decorated = `${clean}\n\n# 仿佛\n\n\`\`\`\n仿佛\n\`\`\`\n\n<!-- 仿佛 -->\n\n“仿佛。”\n`;
  assert.ok(!extractBannedTerms(buildBaseline([{ chapterNo: 1, text: decorated }])).includes('仿佛'));
});

test('empty or punctuation-only suggestions are never marked auto-applicable', () => {
  const text = '雨停了。\n\n他终于明白了。\n';
  const analysis = analyzeChapterText(text, baseline);
  assert.equal(analysis.hits.length, 1);
  assert.equal(analysis.hits[0].suggestion, '');
  assert.equal(analysis.hits[0].autoApplicable, false);
  assert.equal(applyChapterFixes(text, analysis.hits), text);
  const report = formatCheckReport({
    fileLabel: 'chapters/ch01-test.md',
    state: '已开启（当前会话）',
    analysis,
    requestedWrite: true,
    written: false,
    backupLabel: '',
  });
  assert.match(report, /删去本句｜需人工确认/);
  assert.match(report, /未写回：没有可自动应用的替换/);
});

test('outline selection ranks filename > title/opening > body mention and deduplicates paths', () => {
  const filler = '铺垫。'.repeat(80);
  const files = [
    { path: '.novel/outline/body.md', content: `${filler}\n第3章正文深处。` },
    { path: '.novel/outline/ch03-细纲.md', content: '第3章细纲。' },
    { path: '.novel/outline/title.md', content: `第3章 标题\n${filler}` },
    { path: '.novel/outline/open.md', content: `开头就是第3章的事。\n${filler}` },
    { path: '.novel/outline/ch03-细纲.md', content: '重复路径副本。' },
    { path: '.novel/outline/global.md', content: '通用设定。' },
    { path: '.novel/outline/ch04-细纲.md', content: '第4章细纲。' },
  ];
  assert.deepEqual(findOutlinesForChapter(files, 3).map((f) => f.path), [
    '.novel/outline/ch03-细纲.md',
    '.novel/outline/title.md',
    '.novel/outline/open.md',
  ]);
  const mentionOnly = findOutlinesForChapter([
    { path: '.novel/outline/body.md', content: `${filler}\n第3章正文深处。` },
    { path: '.novel/outline/global.md', content: '通用设定。' },
  ], 3);
  assert.deepEqual(mentionOnly.map((f) => f.path), ['.novel/outline/body.md']);
  // A chapter number in a directory name is not a file-name hit and must not
  // outrank a real title/opening match.
  const directoryOnly = findOutlinesForChapter([
    { path: '.novel/outline/ch03/body.md', content: `${filler}\n正文深处。` },
    { path: '.novel/outline/title.md', content: '第3章 标题\n正文。' },
  ], 3);
  assert.deepEqual(directoryOnly.map((f) => f.path), [
    '.novel/outline/title.md',
    '.novel/outline/ch03/body.md',
  ]);
  const global = findOutlinesForChapter([
    { path: '.novel/outline/global.md', content: '通用设定。' },
  ], 3);
  assert.deepEqual(global.map((f) => f.path), ['.novel/outline/global.md']);
});

test('check reports show at most 100 hits while still reporting full totals', () => {
  const text = Array.from({ length: 101 }, () => '她仿佛很愤怒。').join('\n\n');
  const analysis = analyzeChapterText(text, baseline);
  assert.equal(analysis.hits.length, 101);
  const common = {
    fileLabel: 'chapters/ch01-long.md',
    state: '已开启（当前会话）',
    analysis,
  };
  const preview = formatCheckReport({ ...common, requestedWrite: false, written: false, backupLabel: '' });
  assert.equal((preview.match(/【第\d+句｜/g) ?? []).length, MAX_REPORT_HITS);
  assert.match(preview, /仅展示前 100 条；共命中 101 句，未展示 1 句。/);
  assert.match(preview, /预览（未写回）/);
  const written = formatCheckReport({
    ...common,
    requestedWrite: true,
    written: true,
    backupLabel: '.voice-backups/x/chapters/ch01-long.md',
    appliedCount: 101,
  });
  assert.equal((written.match(/【第\d+句｜/g) ?? []).length, MAX_REPORT_HITS);
  assert.match(written, /已写回：按全部命中句处理，共自动应用 101 句；报告仅展示前 100 条，未展示 1 句命中。/);
});

test('paragraph numbers increment only across real paragraph breaks while line numbers stay exact', () => {
  const parsed = parseProseLines('第一行。\n第二行。\n\n第三行。\n');
  assert.deepEqual(parsed.prose.map((p) => p.paragraphNo), [1, 1, 2]);
  assert.deepEqual(parsed.prose.map((p) => p.lineIndex), [0, 1, 3]);

  const text = '他似乎很愤怒。\n她很好。\n\n他终于明白了。\n';
  const hits = hitsFor(text);
  const first = hits.find((hit) => hit.original === '他似乎很愤怒。');
  const last = hits.find((hit) => hit.original === '他终于明白了。');
  assert.ok(first);
  assert.ok(last);
  assert.equal(first.paragraphNo, 1);
  assert.equal(last.paragraphNo, 2);
  assert.equal(last.lineIndex, 3);
});
