// Pure, local text analysis for dsh-style-voice-continuity.
// No network, no model calls, no file I/O, no scoring or ranking.

export const MAX_BASELINE_CHARS = 600;
export const MAX_BRIEF_CHARS = 600;
export const MAX_REPORT_HITS = 100;

const MASK = '\u0000';
const CHAPTER_FILE_RE = /^ch(\d+)(?!\d).*\.md$/i;
const SOURCE_TAG_RE = /【来源：[^】]+】/g;
const TERMINALS = new Set(['。', '！', '？', '!', '?', '…']);
const CLOSERS = new Set(['”', '’', '」', '』', '）', ')', '》', '〉', '】', ']', '"', "'"]);
const COMMA_LIKE = new Set(['，', ',', '；', ';']);
const PUNCT_LIKE = new Set(['，', ',', '；', ';', '、', '。', '！', '？', '!', '?', '…']);
const ALL_PUNCT_RE = /^[\s，,。！？!?…；;：:、（）()【】[\]《》〈〉“”"'‘’「」『』—\-~～·]+$/u;

export function countChars(text) {
  return Array.from(String(text ?? '')).length;
}

export function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function truncateChars(text, max) {
  const chars = Array.from(String(text ?? ''));
  if (chars.length <= max) return { text: chars.join(''), truncated: false };
  if (max <= 0) return { text: '', truncated: true };
  return { text: chars.slice(0, max - 1).join('') + '…', truncated: true };
}

export function parseChapterFile(fileName) {
  const match = CHAPTER_FILE_RE.exec(fileName);
  return match ? Number.parseInt(match[1], 10) : null;
}

export function chapterTag(chapterNo) {
  return `ch${String(chapterNo).padStart(2, '0')}`;
}

function splitLines(text) {
  const lines = [];
  const eolRe = /\r\n|\n|\r/g;
  let cursor = 0;
  let match;
  while ((match = eolRe.exec(text))) {
    lines.push({ content: text.slice(cursor, match.index), eol: match[0] });
    cursor = eolRe.lastIndex;
  }
  lines.push({ content: text.slice(cursor), eol: '' });
  return lines;
}

export function parseProseLines(input) {
  const lines = splitLines(stripBom(String(input ?? '')));
  let frontmatterEnd = -1;
  if (lines[0]?.content.trim() === '---') {
    for (let i = 1; i < lines.length; i += 1) {
      const trimmed = lines[i].content.trim();
      if (trimmed === '---' || trimmed === '...') {
        frontmatterEnd = i;
        break;
      }
    }
  }
  const prose = [];
  let inComment = false;
  let fenceChar = null;
  let fenceLen = 0;
  let paragraphNo = 0;
  let inParagraph = false;

  for (let i = 0; i < lines.length; i += 1) {
    const content = lines[i].content;
    const trimmed = content.trim();
    if (i <= frontmatterEnd) continue;
    if (fenceChar) {
      if (trimmed.startsWith(fenceChar.repeat(fenceLen))) {
        fenceChar = null;
        fenceLen = 0;
      }
      inParagraph = false;
      continue;
    }
    if (inComment) {
      if (content.includes('-->')) inComment = false;
      inParagraph = false;
      continue;
    }
    const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(content);
    if (fence) {
      fenceChar = fence[1][0];
      fenceLen = fence[1].length;
      inParagraph = false;
      continue;
    }
    if (trimmed.startsWith('<!--')) {
      if (!content.includes('-->')) inComment = true;
      inParagraph = false;
      continue;
    }
    if (trimmed === '') {
      inParagraph = false;
      continue;
    }
    if (/^\s{0,3}#{1,6}(?:\s|$)/.test(content)) {
      inParagraph = false;
      continue;
    }
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(content)) {
      inParagraph = false;
      continue;
    }
    if (!inParagraph) {
      paragraphNo += 1;
      inParagraph = true;
    }
    prose.push({ lineIndex: i, paragraphNo, content });
  }
  return { lines, prose };
}

export function dialogueRanges(text) {
  const ranges = [];
  const stack = [];
  const pairs = new Map([['“', '”'], ['「', '」'], ['『', '』']]);
  let asciiOpen = -1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      if (asciiOpen < 0) asciiOpen = i;
      else {
        ranges.push([asciiOpen, i + 1]);
        asciiOpen = -1;
      }
      continue;
    }
    if (pairs.has(ch)) {
      stack.push({ ch, i });
      continue;
    }
    if (stack.length && pairs.get(stack[stack.length - 1].ch) === ch) {
      const top = stack.pop();
      ranges.push([top.i, i + 1]);
    }
  }
  for (const open of stack) ranges.push([open.i, text.length]);
  if (asciiOpen >= 0) ranges.push([asciiOpen, text.length]);
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  return merged;
}

/** Replace quoted dialogue with a sentinel so rules never rewrite natural speech. */
export function maskDialogue(text) {
  const ranges = dialogueRanges(text);
  if (!ranges.length) return text;
  let out = '';
  let cursor = 0;
  for (const [start, end] of ranges) {
    out += text.slice(cursor, start) + MASK.repeat(end - start);
    cursor = end;
  }
  return out + text.slice(cursor);
}

/** Split a prose line into sentence segments, keeping offsets into the line. */
export function tokenizeSentences(content) {
  const out = [];
  const prefix = /^\s*(?:(?:>\s*)+)?(?:[-*+]\s+|\d+[.)、]\s*)?/.exec(content);
  let i = prefix ? prefix[0].length : 0;
  const len = content.length;
  while (i < len) {
    while (i < len && /\s/.test(content[i])) i += 1;
    if (i >= len) break;
    const start = i;
    while (i < len) {
      const ch = content[i];
      if (TERMINALS.has(ch)) {
        while (i < len && TERMINALS.has(content[i])) i += 1;
        while (i < len && CLOSERS.has(content[i])) i += 1;
        break;
      }
      i += 1;
    }
    let end = i;
    while (end > start && /\s/.test(content[end - 1])) end -= 1;
    if (end > start) out.push({ start, end, text: content.slice(start, end) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Style lexicon and measurements
// ---------------------------------------------------------------------------

export const BAN_CANDIDATES = [
  '仿佛整个世界都安静了', '仿佛在诉说着', '命运的齿轮开始转动',
  '嘴角勾起一抹', '嘴角微微上扬', '眼中闪过一丝', '眼神一暗', '眸光一闪',
  '嘴角露出一丝', '眼中闪过一抹', '眼底闪过一丝',
  '深吸一口气', '叹了口气', '无奈地叹了口气', '轻轻叹了口气',
  '心中一紧', '心头一暖', '心中一暖', '心中一颤',
  '空气仿佛凝固', '时间仿佛静止', '空气瞬间安静',
  '说不出的', '难以言喻', '难以名状', '五味杂陈', '百感交集',
  '不由自主', '不由自主地', '鬼使神差', '理所当然', '毫无疑问', '不容置疑',
  '就在这时', '与此同时', '值得一提的是', '总而言之', '综上所述',
  '这一刻，他终于明白', '他终于明白', '她终于明白', '仿佛', '似乎', '好像',
  '不禁', '微微', '轻轻', '淡淡', '缓缓', '默默', '悄然', '一丝', '一抹',
];

const EMOTION_GROUPS = [
  { words: ['愤怒', '恼怒', '气恼', '生气', '气愤', '火冒三丈', '怒不可遏', '怒火中烧', '气急败坏', '恼羞成怒'], action: '攥紧了拳头', adverb: '压着声音' },
  { words: ['悲伤', '伤心', '难过', '悲痛', '哀伤', '心酸', '悲痛欲绝', '泪流满面', '泪如雨下', '泣不成声', '痛不欲生', '悲伤不已', '伤心欲绝'], action: '喉咙发紧', adverb: '声音低了下去' },
  { words: ['害怕', '恐惧', '惊恐', '恐慌', '惶恐', '惊慌', '大惊失色', '惊恐万分', '惊慌失措', '心惊胆战', '提心吊胆', '毛骨悚然'], action: '后背绷紧', adverb: '声音发紧' },
  { words: ['紧张', '忐忑', '不安', '焦虑', '局促', '忐忑不安', '坐立不安', '心急如焚', '心急火燎', '忧心忡忡', '心乱如麻', '焦虑极了', '紧张极了', '害怕极了'], action: '指尖发凉', adverb: '呼吸放轻' },
  { words: ['开心', '高兴', '快乐', '喜悦', '兴奋', '欣喜', '欣喜若狂', '喜出望外', '心花怒放', '激动', '激动万分', '喜滋滋', '美滋滋', '开心极了', '高兴极了', '兴奋极了'], action: '嘴角弯起来', adverb: '声音亮了些' },
  { words: ['惊讶', '吃惊', '震惊', '诧异', '愕然', '目瞪口呆', '难以置信', '惊讶极了', '震惊极了'], action: '停住动作', adverb: '声音顿了一下' },
  { words: ['委屈', '冤枉', '憋屈', '委屈极了'], action: '抿紧嘴唇', adverb: '声音低了下去' },
  { words: ['无奈', '沮丧', '失落', '失望', '泄气', '灰心', '垂头丧气', '闷闷不乐', '失望极了'], action: '别开视线', adverb: '声音低了下去' },
  { words: ['羞愧', '愧疚', '内疚', '羞耻', '难为情', '后悔', '懊悔', '后悔不已', '后悔莫及', '羞愧难当', '羞愧不已', '愧疚不已', '羞愧极了', '愧疚极了'], action: '低下头', adverb: '声音低了下去' },
  { words: ['感动', '感动不已', '热泪盈眶', '泪目', '感动极了'], action: '喉咙发紧', adverb: '声音发哑' },
  { words: ['五味杂陈', '百感交集', '难以言喻', '难以名状', '不知所措'], action: '嘴唇动了动', adverb: '声音顿了一下' },
  { words: ['厌恶', '反感', '恶心', '憎恨', '仇恨', '嫌弃'], action: '皱起眉', adverb: '声音冷了下来' },
  { words: ['愣住', '怔住', '呆住'], action: '停住动作', adverb: '声音顿了一下' },
  { words: ['如释重负', '松了口气'], action: '肩膀松下来', adverb: '声音缓下来' },
  { words: ['绝望', '万念俱灰', '绝望极了'], action: '手指收拢', adverb: '声音低了下去' },
  { words: ['烦躁', '心烦', '不耐烦', '焦躁', '烦躁极了'], action: '眉心拧紧', adverb: '语气重了些' },
  { words: ['期待', '兴奋极了'], action: '向前倾了倾身', adverb: '声音轻快' },
  { words: ['痛苦', '痛苦不堪', '痛苦万分'], action: '喉咙发紧', adverb: '声音低了下去' },
];

const ACTION_WORDS = [
  '转过身', '扭过头', '转过身去', '抬起头', '低下头', '别过头', '侧过身',
  '伸出手', '收回手', '抬起手', '放下手', '握紧', '攥紧', '攥着', '捏住', '捏着',
  '推开', '拉开', '关上', '打开', '放下', '拿起', '站起', '坐下', '起身', '停住',
  '愣住', '皱眉', '抿嘴', '咬了咬', '咽下', '吸气', '呼气', '笑出声', '盯着', '瞥了',
  '扫了', '走进', '走出', '靠在', '贴着', '后退', '跑了', '快步', '点头', '摇头',
  '垂下', '按住', '扶着', '撑住', '敲了', '踢了', '翻过', '递过', '接过', '放在',
  '搁在', '停在', '摸了摸', '搓了', '擦了', '拍在', '拍着', '指着', '抓起', '拎起',
  '扯了', '拽住', '缩了缩', '挪了', '弯腰', '蹲下', '凑近', '退开', '张开', '合上',
  '回头', '低头', '抬头', '伸手', '转身', '沉默',
];

const SENSE_WORDS = [
  '光线', '光影', '灯光', '月光', '阳光', '影子', '影子', '声音', '声响', '回声',
  '气味', '味道', '气息', '风', '雨', '雪', '冷', '热', '凉', '烫', '湿', '干',
  '疼', '痛', '亮', '暗', '香', '臭', '粗糙', '光滑', '柔软', '硬', '沉', '轻',
  '暖', '寒', '冰', '刺鼻', '潮湿', '干燥', '昏暗', '刺眼', '嘈杂', '寂静', '发凉',
  '发烫', '发紧', '发抖', '发白', '发红',
];

const EMO_WORDS = [...new Set(EMOTION_GROUPS.flatMap((group) => group.words))]
  .sort((a, b) => b.length - a.length);
const EMO_ALT = EMO_WORDS.join('|');
const EMO_BY_WORD = new Map();
for (const group of EMOTION_GROUPS) {
  for (const word of group.words) {
    if (!EMO_BY_WORD.has(word)) EMO_BY_WORD.set(word, { action: group.action, adverb: group.adverb });
  }
}
const EMO_IDIOM_RE = /心中一紧|心头一暖|鼻子一酸|心里一沉|心口一窒|心猛地一沉|心口发紧|心头一颤/g;
const EMO_IDIOMS = {
  心中一紧: { action: '攥紧了拳头', adverb: '呼吸一滞' },
  心头一暖: { action: '嘴角弯起来', adverb: '声音软下来' },
  鼻子一酸: { action: '喉咙发紧', adverb: '声音低了下去' },
  心里一沉: { action: '脚步顿住', adverb: '声音沉了下去' },
  心口一窒: { action: '呼吸一滞', adverb: '声音发紧' },
  心猛地一沉: { action: '脚步顿住', adverb: '声音沉了下去' },
  心口发紧: { action: '攥紧了拳头', adverb: '声音发紧' },
  心头一颤: { action: '指尖一抖', adverb: '声音顿了一下' },
};

const DEGREE = '(?:感到|感觉到?|觉得|变得|显得|十分|非常|特别|格外|有些|有点|有点儿|很|太|好|真|极其|极为|异常|无比)';
const EMPHASIS = '(?:一阵|一股|一丝|一种|满腔|满心)';
const EMO = `(?:${EMO_ALT})`;
const EMOTION_PATTERNS = [
  new RegExp(`(?:感到|感觉到?|觉得|变得|显得|其实是)${DEGREE}?${EMO}`, 'g'),
  new RegExp(`(?:心里|心中|内心|心底|内心深处)${DEGREE}?${EMPHASIS}?${EMO}`, 'g'),
  new RegExp(`${DEGREE}${EMO}`, 'g'),
  new RegExp(`${EMPHASIS}${EMO}`, 'g'),
  new RegExp(`${EMO}(?:涌上心头|涌上来|涌起|席卷|攫住|蔓延|袭来|充满|填满|翻涌)`, 'g'),
  new RegExp(`${EMO}(?:极了|不已|万分|难当|难耐|欲绝|至极|透顶)`, 'g'),
];

const NEG_A = '([^，,。！？!?；;：:\\n\\u0000]+?)';
const NEG_B = '([^，,。！？!?；;：:\\n\\u0000]+)';
const NEGATION_PATTERNS = [
  new RegExp(`(?<!是)(?:并不是|不是|并非)\\s*${NEG_A}\\s*[，,；;]?\\s*(?:而是|只是|反倒是|反而是|却是|而是说)\\s*${NEG_B}`, 'g'),
  new RegExp(`(?<!是)(?:并不是|不是|并非)\\s*${NEG_A}\\s*[，,；;]\\s*(?:而)?是\\s*${NEG_B}`, 'g'),
];

const ELEVATION_PATTERNS = [
  /仿佛整个世界都?(?:安静|静止|凝固)(?:了|下来)?/g,
  /整个世界(?:仿佛|似乎|好像)?都?(?:安静|静止|凝固)(?:了|下来)?/g,
  /(?:时间|这一刻|空气|画面)(?:仿佛|似乎|好像)?(?:都)?(?:静止|凝固|停了|停滞)(?:了|下来)?/g,
  /(?:仿佛|似乎|好像)在(?:诉说|告诉)着?[^。！？!?…\u0000]{0,12}/g,
  /(?:这|那)(?:就是|便是|才是|大概就是|或许就是)(?:成长|人生|青春|爱情|命运|生活|生命|活着的意义|爱的意义|意义)[^。！？!?…\u0000]{0,4}/g,
  /(?:他|她|我)?(?:终于|总算)(?:明白|懂得|意识到|知道|领悟)了?[^。！？!?…\u0000]{0,16}(?:道理|意义|答案|成长|人生|爱|命运|什么)/g,
  /(?:他|她|我)?(?:终于|总算)(?:明白|懂得|意识到|知道|领悟)了?(?=[，,。！？!?…]|$)/g,
  /(?:以后|今后|从此|未来的日子|余生)(?:的)?(?:路|日子|人生)(?:还长|才刚开始|要自己走)/g,
  /(?:这一刻|这一瞬|那一瞬)(?:，|,)?(?:他|她|我)(?:仿佛|似乎)?(?:明白|懂得|意识到|长大了)/g,
  /仿佛(?:看见|看到|听见)了?(?:命运|未来|希望|光)/g,
  /(?:一切|所有)(?:都)?(?:值得|有了答案|释然|尘埃落定)(?:了)?/g,
  /(?:风|阳光|月光|夜色|雨)(?:仿佛|似乎)?在(?:诉说|低语|见证|嘲笑)/g,
  /(?:命运|时光|岁月)(?:的)?(?:齿轮|长河|洪流)/g,
];

const ACTION_RE = new RegExp([...new Set(ACTION_WORDS)].sort((a, b) => b.length - a.length).join('|'), 'g');
const SENSE_RE = new RegExp([...new Set(SENSE_WORDS)].sort((a, b) => b.length - a.length).join('|'), 'g');

function newMatch(text, index, action, adverb) {
  return { start: index, end: index + text.length, text, action, adverb };
}

/** Non-overlapping matches, longest-first at the same start. */
function resolveOverlaps(matches) {
  matches.sort((a, b) => a.start - b.start || b.end - a.end);
  const picked = [];
  let lastEnd = -1;
  for (const match of matches) {
    if (match.start < lastEnd) continue;
    picked.push(match);
    lastEnd = match.end;
  }
  return picked;
}

export function findEmotionMatches(text) {
  const masked = maskDialogue(text);
  const found = [];
  for (const pattern of EMOTION_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(masked))) {
      const span = match[0];
      let phrase = EMO_WORDS.find((word) => span.includes(word));
      let phraseKey = phrase;
      if (!phrase) {
        EMO_IDIOM_RE.lastIndex = 0;
        const idiom = EMO_IDIOM_RE.exec(span);
        if (idiom) phraseKey = idiom[0];
      }
      const map = phraseKey ? EMO_BY_WORD.get(phraseKey) ?? EMO_IDIOMS[phraseKey] : null;
      if (!map) continue;
      found.push(newMatch(span, match.index, map.action, map.adverb));
    }
  }
  EMO_IDIOM_RE.lastIndex = 0;
  let idiomMatch;
  while ((idiomMatch = EMO_IDIOM_RE.exec(masked))) {
    const map = EMO_IDIOMS[idiomMatch[0]];
    found.push(newMatch(idiomMatch[0], idiomMatch.index, map.action, map.adverb));
  }
  return resolveOverlaps(found);
}

export function findNegations(text) {
  const masked = maskDialogue(text);
  const found = [];
  for (const pattern of NEGATION_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(masked))) {
      found.push({ start: match.index, end: match.index + match[0].length, a: match[1], b: match[2] });
    }
  }
  return resolveOverlaps(found);
}

export function findElevationMatches(text) {
  const masked = maskDialogue(text);
  const found = [];
  for (const pattern of ELEVATION_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(masked))) {
      found.push({ start: match.index, end: match.index + match[0].length, text: match[0] });
    }
  }
  return resolveOverlaps(found);
}

function isPunctuationOnly(text) {
  return ALL_PUNCT_RE.test(text.trim());
}

function cleanupPunctuation(text) {
  let s = text;
  let previous;
  do {
    previous = s;
    s = s.replace(/([。！？!?…])\s*[，,；;、]/g, '$1');
    s = s.replace(/([，,；;、])\s*([，,；;、])/g, '$1');
    s = s.replace(/[，,；;、]\s*(?=[。！？!?…]|$)/g, '');
    s = s.replace(/^[，,；;、]\s*/g, '');
    s = s.replace(/\s+([，,。！？!?…；;：:、])/g, '$1');
  } while (s !== previous);
  s = s.trim();
  return isPunctuationOnly(s) ? '' : s;
}

function rewriteNegation(sentence, match) {
  const before = sentence.slice(0, match.start);
  const trimmedBefore = before.replace(/\s+$/g, '');
  const previousChar = trimmedBefore.slice(-1);
  const b = match.b.trim();
  const emoWord = EMO_WORDS.find((word) => b.startsWith(word));
  const emoMap = emoWord ? EMO_BY_WORD.get(emoWord) : null;
  let replacement;
  if (emoMap && !/[这那此]/.test(previousChar)) {
    replacement = emoMap.action;
  } else if (/[这那此]/.test(previousChar)) {
    replacement = `才是${b}`;
  } else if (previousChar === '' || /[，,。！？!?；;：:\s]/.test(previousChar)) {
    replacement = b;
  } else {
    replacement = `其实是${b}`;
  }
  return { start: match.start, end: match.end, replacement };
}

function applyEmotionMatches(sentence, matches) {
  let out = sentence;
  const ordered = [...matches].sort((a, b) => b.start - a.start);
  for (const match of ordered) {
    const before = out.slice(0, match.start);
    const after = out.slice(match.end);
    const adverbial = after[0] === '地';
    const complement = before.slice(-1) === '得';
    const replacement = adverbial || !complement ? match.action : match.adverb;
    let rest = adverbial ? after.slice(1) : after;
    if (adverbial || !complement) {
      if (rest[0] === '了') rest = rest.slice(1);
    }
    out = before + replacement + rest;
  }
  return out;
}

function trimElevation(sentence, matches) {
  let s = sentence;
  const ordered = [...matches].sort((a, b) => b.start - a.start);
  for (const match of ordered) {
    const masked = maskDialogue(s);
    let clauseStart = match.start;
    while (clauseStart > 0 && !COMMA_LIKE.has(masked[clauseStart - 1])) clauseStart -= 1;
    let clauseEnd = match.end;
    while (clauseEnd < s.length && !PUNCT_LIKE.has(masked[clauseEnd])) clauseEnd += 1;
    const leadingComma = clauseStart > 0 && COMMA_LIKE.has(s[clauseStart - 1]);
    let deleteStart;
    let deleteEnd;
    if (match.start - clauseStart <= 2) {
      deleteStart = leadingComma ? clauseStart - 1 : clauseStart;
      deleteEnd = clauseEnd;
      if (!leadingComma && COMMA_LIKE.has(s[clauseEnd] ?? '')) deleteEnd = clauseEnd + 1;
    } else {
      deleteStart = match.start;
      deleteEnd = clauseEnd;
    }
    if (deleteEnd > deleteStart) s = s.slice(0, deleteStart) + s.slice(deleteEnd);
  }
  return s;
}

/** An elevating sentence at the end of a paragraph is a paragraph-end flourish. */
function elevationMatchesAtEnd(text) {
  // Callers have already checked that this sentence ends its paragraph. The
  // flourish normally closes the final sentence, but a sentence-opening
  // realization ("她终于明白，有些话……。") is also a paragraph-end flourish
  // even though more words follow the trigger.
  const matches = findElevationMatches(text);
  if (!matches.length) return [];
  const trimmedEnd = text.replace(/[\s。！？!?…]+$/u, '').length;
  const last = matches[matches.length - 1];
  if (last.end >= trimmedEnd - 1) return [last];
  const opening = text.slice(matches[0].start);
  const realization = /^(?:他|她|我)?(?:终于|总算)(?:明白|懂得|意识到|知道|领悟)了?[，,]/.exec(opening);
  return realization && matches[0].start === 0 ? [matches[0]] : [];
}

function stripBannedInNarration(sentence, bannedTerms) {
  let s = sentence;
  for (let pass = 0; pass < 8; pass += 1) {
    let changed = false;
    const ranges = dialogueRanges(s);
    for (const term of bannedTerms) {
      if (!term) continue;
      let from = 0;
      while (from <= s.length - term.length) {
        const index = s.indexOf(term, from);
        if (index < 0) break;
        const inDialogue = ranges.some(([start, end]) => index >= start && index + term.length <= end);
        if (!inDialogue) {
          s = s.slice(0, index) + s.slice(index + term.length);
          changed = true;
          break;
        }
        from = index + term.length;
      }
      if (changed) break;
    }
    if (!changed) break;
  }
  return s;
}

function suggestSentenceText(sentence, isParagraphEnd, bannedTerms) {
  let s = sentence;
  for (let pass = 0; pass < 4; pass += 1) {
    const negations = findNegations(s);
    if (!negations.length) break;
    const edit = rewriteNegation(s, negations[0]);
    const next = s.slice(0, edit.start) + edit.replacement + s.slice(edit.end);
    if (next === s) break;
    s = next;
  }
  s = stripBannedInNarration(s, bannedTerms);
  for (let pass = 0; pass < 3; pass += 1) {
    const emotions = findEmotionMatches(s);
    if (!emotions.length) break;
    const next = applyEmotionMatches(s, emotions);
    if (next === s) break;
    s = next;
  }
  if (isParagraphEnd) {
    const elevations = elevationMatchesAtEnd(s);
    if (elevations.length) s = trimElevation(s, elevations);
  }
  return cleanupPunctuation(s);
}

export function extractBannedTerms(baseline) {
  const lines = String(baseline ?? '').split(/\r\n|\n|\r/);
  let inSection = false;
  const terms = [];
  const seen = new Set();
  for (const line of lines) {
    if (/^##\s/.test(line)) {
      if (!inSection && line.includes('禁语')) inSection = true;
      else if (inSection) break;
      continue;
    }
    if (!inSection) continue;
    const bullet = /^\s*[-*+]\s+(.+?)\s*$/.exec(line);
    if (!bullet) continue;
    let item = bullet[1].replace(SOURCE_TAG_RE, '').trim();
    item = item.replace(/^`|`$/g, '').trim();
    if (!item || ALL_PUNCT_RE.test(item) || item.startsWith('（') || item.startsWith('(')) continue;
    if (!seen.has(item)) {
      seen.add(item);
      terms.push(item);
    }
  }
  return terms;
}

function classifySentence(text, isParagraphEnd, bannedTerms) {
  const categories = [];
  const banned = bannedTerms.filter((term) => term && text.includes(term));
  let bannedOutsideDialogue = false;
  if (banned.length) {
    const ranges = dialogueRanges(text);
    for (const term of banned) {
      let from = 0;
      while (from <= text.length - term.length) {
        const index = text.indexOf(term, from);
        if (index < 0) break;
        if (!ranges.some(([start, end]) => index >= start && index + term.length <= end)) {
          bannedOutsideDialogue = true;
          break;
        }
        from = index + term.length;
      }
      if (bannedOutsideDialogue) break;
    }
  }
  if (banned.length) categories.push(`禁语（${banned.join('、')}）`);
  if (findEmotionMatches(text).length) categories.push('情绪直述');
  if (isParagraphEnd && elevationMatchesAtEnd(text).length) categories.push('段末升华');
  if (findNegations(text).length) categories.push('否定-修正');
  return { categories, banned, dialogueProtected: banned.length > 0 && !bannedOutsideDialogue };
}

export function analyzeChapterText(text, baseline) {
  const bannedTerms = extractBannedTerms(baseline);
  const { prose } = parseProseLines(text);
  const hits = [];
  let sentenceNo = 0;
  let sentenceCount = 0;
  for (let pIndex = 0; pIndex < prose.length; pIndex += 1) {
    const paragraph = prose[pIndex];
    const sentences = tokenizeSentences(paragraph.content);
    const isLastLineOfParagraph = pIndex === prose.length - 1
      || prose[pIndex + 1].paragraphNo !== paragraph.paragraphNo;
    for (let i = 0; i < sentences.length; i += 1) {
      sentenceNo += 1;
      sentenceCount += 1;
      const segment = sentences[i];
      const isParagraphEnd = isLastLineOfParagraph && i === sentences.length - 1;
      const { categories, banned, dialogueProtected } = classifySentence(segment.text, isParagraphEnd, bannedTerms);
      if (!categories.length) continue;
      const candidate = suggestSentenceText(segment.text, isParagraphEnd, banned);
      // An empty (or punctuation-only) suggestion means "delete the sentence";
      // never auto-delete: report it for human confirmation instead.
      const autoApplicable = !isEmptyOrPunctuation(candidate) && candidate !== segment.text;
      const suggestion = autoApplicable ? candidate : '';
      hits.push({
        sentenceNo,
        paragraphNo: paragraph.paragraphNo,
        lineIndex: paragraph.lineIndex,
        start: segment.start,
        end: segment.end,
        original: segment.text,
        suggestion,
        categories,
        banned,
        dialogueProtected,
        autoApplicable,
      });
    }
  }
  return {
    hits,
    sentenceCount,
    paragraphCount: prose.length ? prose[prose.length - 1].paragraphNo : 0,
    bannedTerms,
  };
}

function isEmptyOrPunctuation(text) {
  const trimmed = String(text ?? '').trim();
  return trimmed === '' || ALL_PUNCT_RE.test(trimmed);
}

/** Apply analyzed edits to the original text. Untouched lines are copied verbatim. */
export function applyChapterFixes(text, hits) {
  const source = String(text ?? '');
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : '';
  const lines = splitLines(stripBom(source));
  const byLine = new Map();
  for (const hit of hits) {
    if (!byLine.has(hit.lineIndex)) byLine.set(hit.lineIndex, []);
    byLine.get(hit.lineIndex).push(hit);
  }
  for (const [lineIndex, edits] of byLine) {
    const line = lines[lineIndex];
    if (!line) continue;
    let content = line.content;
    const ordered = edits.filter((edit) => edit.autoApplicable !== false).sort((a, b) => b.start - a.start);
    for (const edit of ordered) {
      content = content.slice(0, edit.start) + edit.suggestion + content.slice(edit.end);
    }
    line.content = content;
  }
  return bom + lines.map((line) => line.content + line.eol).join('');
}

// ---------------------------------------------------------------------------
// Baseline synthesis
// ---------------------------------------------------------------------------

function countRegex(text, pattern) {
  pattern.lastIndex = 0;
  const matches = text.match(pattern);
  pattern.lastIndex = 0;
  return matches ? matches.length : 0;
}

function median(numbers) {
  if (!numbers.length) return 0;
  const sorted = [...numbers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function visibleChars(text) {
  return countChars(text.replace(/\s+/g, ''));
}

// Compound words that contain 我/他/她 as an ordinary character, not as a
// personal pronoun. Mask them before counting narrative person.
const NON_PRONOUN_COMPOUNDS = [
  '我们', '自我', '忘我', '唯我', '无我', '大我', '小我', '本我', '超我',
  '其他', '其它', '他人', '他者', '他乡', '他日', '他处', '他物', '他国', '他方', '他年',
];
const NON_PRONOUN_RE = new RegExp(
  [...NON_PRONOUN_COMPOUNDS]
    .sort((a, b) => b.length - a.length)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|'),
  'g',
);

function countPersonPronouns(narration) {
  const masked = String(narration ?? '').replace(NON_PRONOUN_RE, (match) => MASK.repeat(match.length));
  return {
    self: masked.split('我').length - 1,
    other: (masked.split('他').length - 1) + (masked.split('她').length - 1),
  };
}

function measureChapter(chapter) {
  const { prose } = parseProseLines(chapter.text);
  const sentenceLengths = [];
  let dialogueChars = 0;
  let totalChars = 0;
  let elevationEndings = 0;
  const narrationParts = [];
  for (let index = 0; index < prose.length; index += 1) {
    const paragraph = prose[index];
    const visible = visibleChars(paragraph.content);
    totalChars += visible;
    for (const [start, end] of dialogueRanges(paragraph.content)) {
      const inner = paragraph.content.slice(start + 1, end - 1);
      dialogueChars += visibleChars(inner);
    }
    narrationParts.push(maskDialogue(paragraph.content));
    const sentences = tokenizeSentences(paragraph.content);
    for (const sentence of sentences) sentenceLengths.push(visibleChars(sentence.text));
    const isLastLineOfParagraph = index === prose.length - 1
      || prose[index + 1].paragraphNo !== paragraph.paragraphNo;
    if (sentences.length && isLastLineOfParagraph) {
      const last = sentences[sentences.length - 1];
      if (findElevationMatches(last.text).length) elevationEndings += 1;
    }
  }
  const proseText = prose.map((p) => p.content).join('\n');
  const narration = narrationParts.join('\n');
  const { self: pronounSelf, other: pronounOther } = countPersonPronouns(narration);
  const allText = proseText;
  const sentenceCount = sentenceLengths.length;
  const paragraphCount = prose.length ? prose[prose.length - 1].paragraphNo : 0;
  return {
    chapterNo: chapter.chapterNo,
    text: chapter.text,
    narration,
    sentenceLengths,
    sentenceCount,
    paragraphCount,
    visibleChars: totalChars,
    dialogueChars,
    dialogueRatio: totalChars ? dialogueChars / totalChars : 0,
    avgParagraph: paragraphCount ? totalChars / paragraphCount : 0,
    shortCount: sentenceLengths.filter((n) => n <= 12).length,
    longCount: sentenceLengths.filter((n) => n >= 25).length,
    actionCount: countRegex(allText, ACTION_RE),
    senseCount: countRegex(allText, SENSE_RE),
    elevationEndings,
    pronounSelf,
    pronounOther,
  };
}

function aggregateStats(chapters) {
  const allLengths = chapters.flatMap((c) => c.sentenceLengths);
  const sum = (key) => chapters.reduce((total, chapter) => total + chapter[key], 0);
  const visible = sum('visibleChars');
  const dialogue = sum('dialogueChars');
  const sentenceCount = allLengths.length;
  const paragraphCount = sum('paragraphCount');
  const actionCount = sum('actionCount');
  const senseCount = sum('senseCount');
  return {
    sentenceCount,
    paragraphCount,
    visibleChars: visible,
    dialogueChars: dialogue,
    dialogueRatio: visible ? dialogue / visible : 0,
    medianSentence: median(allLengths),
    shortRatio: sentenceCount ? allLengths.filter((n) => n <= 12).length / sentenceCount : 0,
    longRatio: sentenceCount ? allLengths.filter((n) => n >= 25).length / sentenceCount : 0,
    avgParagraph: paragraphCount ? visible / paragraphCount : 0,
    actionDensity: visible ? (actionCount / visible) * 1000 : 0,
    senseDensity: visible ? (senseCount / visible) * 1000 : 0,
    elevationEndings: sum('elevationEndings'),
    pronounSelf: sum('pronounSelf'),
    pronounOther: sum('pronounOther'),
  };
}

function pickByChapter(chapters, score, { excludeNoSentences = false, preferMax = true } = {}) {
  const eligible = chapters.filter((c) => !excludeNoSentences || c.sentenceCount > 0);
  if (!eligible.length) return null;
  let best = eligible[0];
  let bestScore = score(best);
  for (const chapter of eligible.slice(1)) {
    const value = score(chapter);
    if ((preferMax && value > bestScore) || (!preferMax && value < bestScore)) {
      best = chapter;
      bestScore = value;
    }
  }
  return best;
}

function pickClosest(chapters, target, score, tie = (c) => c.visibleChars) {
  if (!chapters.length) return null;
  let best = chapters[0];
  let bestDistance = Math.abs(score(best) - target);
  let bestTie = tie(best);
  for (const chapter of chapters.slice(1)) {
    const distance = Math.abs(score(chapter) - target);
    const tieValue = tie(chapter);
    if (distance < bestDistance - 1e-9 || (Math.abs(distance - bestDistance) <= 1e-9 && tieValue > bestTie)) {
      best = chapter;
      bestDistance = distance;
      bestTie = tieValue;
    }
  }
  return best;
}

function pct(value) {
  return `${Math.round(value * 100)}%`;
}

function buildRules(chapters, stats) {
  const rules = [];
  const withSentences = chapters.filter((c) => c.sentenceCount > 0);

  // 1. Sentence shape.
  let sentenceLabel;
  let sentenceAdvice;
  if (stats.medianSentence <= 18) {
    sentenceLabel = '短句推进';
    sentenceAdvice = '一个动作或一个信息就收句，不连续堆叠修饰语';
  } else if (stats.longRatio >= 0.25) {
    sentenceLabel = '长句铺陈';
    sentenceAdvice = '长句里按动作先后分层，逗号后先落具体信息，再给判断';
  } else {
    sentenceLabel = '长短句交错';
    sentenceAdvice = '关键动作前用短句顿一下，铺陈情绪与环境时再用长句';
  }
  const sentenceSource = pickClosest(withSentences, stats.medianSentence, (c) => median(c.sentenceLengths), (c) => c.sentenceCount)
    ?? chapters[0];
  rules.push({
    id: 'sentence',
    optional: false,
    text: `- ${sentenceLabel}：本稿句长中位数约 ${stats.medianSentence} 字，短句占 ${pct(stats.shortRatio)}、长句占 ${pct(stats.longRatio)}；${sentenceAdvice}。【来源：${chapterTag(sentenceSource.chapterNo)}】`,
  });

  // 2. Dialogue balance.
  let dialogueLabel;
  let dialogueAdvice;
  if (stats.dialogueRatio >= 0.5) {
    dialogueLabel = '对白密集';
    dialogueAdvice = '让对白自己推动冲突，少用转述补话，每句对白换一个动作落点';
  } else if (stats.dialogueRatio <= 0.15) {
    dialogueLabel = '叙述为主，对白很少';
    dialogueAdvice = '关键冲突处让人物直接开口，不把对白全压进转述';
  } else {
    dialogueLabel = '对白与叙述交错';
    dialogueAdvice = '叙述留出动作与停顿，对白后不急着解释';
  }
  let dialogueSource;
  if (stats.dialogueRatio >= 0.5) {
    dialogueSource = pickByChapter(chapters, (c) => c.dialogueRatio, { preferMax: true });
  } else if (stats.dialogueRatio <= 0.15) {
    dialogueSource = pickByChapter(chapters, (c) => c.dialogueRatio, { preferMax: false });
  } else {
    dialogueSource = pickClosest(chapters, stats.dialogueRatio, (c) => c.dialogueRatio);
  }
  rules.push({
    id: 'dialogue',
    optional: false,
    text: `- ${dialogueLabel}：对白约占 ${pct(stats.dialogueRatio)}，叙述约占 ${pct(1 - stats.dialogueRatio)}；${dialogueAdvice}。【来源：${chapterTag(dialogueSource.chapterNo)}】`,
  });

  // 3. Paragraph rhythm.
  let paragraphLabel;
  let paragraphAdvice;
  if (stats.avgParagraph <= 45) {
    paragraphLabel = '短段换气';
    paragraphAdvice = '每段只落一个动作或一个信息，换段来换气，不把解释堆进同一段';
  } else if (stats.avgParagraph >= 100) {
    paragraphLabel = '段落厚实';
    paragraphAdvice = '一段内用动作与对白分层，环境只留推动情节的那一笔';
  } else {
    paragraphLabel = '中段为主';
    paragraphAdvice = '段内先动作后对白，段末不另起总结，留给下一段推进';
  }
  let paragraphSource;
  if (stats.avgParagraph <= 45) {
    paragraphSource = pickByChapter(chapters, (c) => c.avgParagraph, { preferMax: false });
  } else if (stats.avgParagraph >= 100) {
    paragraphSource = pickByChapter(chapters, (c) => c.avgParagraph, { preferMax: true });
  } else {
    paragraphSource = pickClosest(chapters, stats.avgParagraph, (c) => c.avgParagraph);
  }
  rules.push({
    id: 'paragraph',
    optional: false,
    text: `- ${paragraphLabel}：本稿平均每段约 ${Math.round(stats.avgParagraph)} 字；${paragraphAdvice}。【来源：${chapterTag(paragraphSource.chapterNo)}】`,
  });

  // 4. Concrete action + sensory detail.
  let actionLabel;
  let actionAdvice;
  if (stats.actionDensity >= 18) {
    actionLabel = '动作落点具体';
    actionAdvice = '多写转身、伸手、放下这类可见动作，少用心理形容词';
  } else if (stats.actionDensity <= 8) {
    actionLabel = '心理与叙述偏多';
    actionAdvice = '每个情绪节点补一个可见动作，让身体先说话';
  } else {
    actionLabel = '动作与心理相间';
    actionAdvice = '动作后跟一句感官或对白，不急着替人物解释';
  }
  const actionSource = pickByChapter(chapters, (c) => c.actionCount / Math.max(1, c.visibleChars), { preferMax: true });
  rules.push({
    id: 'action',
    optional: false,
    text: `- ${actionLabel}：动作词约每千字 ${Math.round(stats.actionDensity)} 次，感官细节约每千字 ${stats.senseDensity.toFixed(1)} 次；${actionAdvice}。【来源：${chapterTag(actionSource.chapterNo)}】`,
  });

  // 5. Optional ending rule, only when clean paragraph endings are observed.
  const cleanChapters = chapters.filter((c) => c.elevationEndings === 0 && c.paragraphCount > 0);
  const elevationRatio = stats.paragraphCount ? stats.elevationEndings / stats.paragraphCount : 1;
  if (cleanChapters.length && elevationRatio <= 0.04) {
    const endingSource = pickByChapter(cleanChapters, (c) => c.paragraphCount, { preferMax: true });
    rules.push({
      id: 'ending',
      optional: true,
      text: `- 段末留白：段末停在动作、对白或事实上，不另加总结句，章末也收在具体画面；本稿段末升华句占比 ${pct(elevationRatio)}。【来源：${chapterTag(endingSource.chapterNo)}】`,
    });
  }

  // Anchor: exactly one, derived from the dominant narrative person.
  const firstPerson = stats.pronounSelf > stats.pronounOther;
  let anchorSource;
  if (firstPerson) {
    anchorSource = pickByChapter(chapters, (c) => c.pronounSelf / Math.max(1, c.visibleChars), { preferMax: true });
  } else {
    anchorSource = pickByChapter(chapters, (c) => c.pronounOther / Math.max(1, c.visibleChars), { preferMax: true });
  }
  anchorSource = anchorSource ?? chapters[0];
  const anchorText = firstPerson
    ? `- 第一人称限知：只写“我”的所见、所闻、所感，不跳入他人内心；用对白与动作推进。【来源：${chapterTag(anchorSource.chapterNo)}】`
    : `- 第三人称限知：镜头贴着人物的动作与感官走，不越界写他人内心；用对白与动作推进。【来源：${chapterTag(anchorSource.chapterNo)}】`;

  return { rules, anchorText };
}

function buildBannedList(chapters) {
  const counts = new Map();
  const firstChapter = new Map();
  const order = new Map(BAN_CANDIDATES.map((term, index) => [term, index]));
  for (const chapter of chapters) {
    // Only narrative prose (not dialogue, headings, code, HTML comments or
    // frontmatter) feeds candidate ban statistics.
    const narration = typeof chapter.narration === 'string'
      ? chapter.narration
      : measureChapter(chapter).narration;
    for (const term of BAN_CANDIDATES) {
      const count = narration.split(term).length - 1;
      if (!count) continue;
      counts.set(term, (counts.get(term) ?? 0) + count);
      if (!firstChapter.has(term)) firstChapter.set(term, chapter.chapterNo);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || order.get(a[0]) - order.get(b[0]))
    .slice(0, 8)
    .map(([term]) => ({ term, source: firstChapter.get(term), count: counts.get(term) }));
}

function renderBaseline(rules, banned, anchorText) {
  const sections = ['# 风格基线', '', '## 具体写法'];
  for (const rule of rules) sections.push(rule.text);
  sections.push('', '## 禁语与套话');
  if (banned.length) {
    for (const item of banned) sections.push(`- ${item.term}【来源：${chapterTag(item.source)}】`);
  } else {
    sections.push('（未检出常见套话，可手工补充）');
  }
  sections.push('', '## 叙事锚点', anchorText);
  return `${sections.join('\n')}\n`;
}

/**
 * Build the editable baseline from confirmed chapters.
 * Deterministic and local-only: it measures local prose patterns, nothing else.
 */
export function buildBaseline(chapters) {
  const measured = chapters
    .map((chapter) => measureChapter(chapter))
    .sort((a, b) => a.chapterNo - b.chapterNo);
  if (!measured.length) throw new Error('没有可用的章节稿件：请先在 chapters/ 下准备至少一个 chNN 章节文件。');
  const stats = aggregateStats(measured);
  if (stats.visibleChars < 40) throw new Error('章节稿件内容过少（不足 40 个可见字符），无法提炼可靠基线。');
  const { rules, anchorText } = buildRules(measured, stats);
  const banned = buildBannedList(measured);
  let keptRules = [...rules];
  let keptBanned = [...banned];
  let markdown = renderBaseline(keptRules, keptBanned, anchorText);
  while (countChars(markdown) > MAX_BASELINE_CHARS && keptRules.length > 4) {
    keptRules = keptRules.filter((rule) => !rule.optional);
    if (keptRules.length === rules.length) break;
    markdown = renderBaseline(keptRules, keptBanned, anchorText);
  }
  while (countChars(markdown) > MAX_BASELINE_CHARS && keptBanned.length > 0) {
    keptBanned.pop();
    markdown = renderBaseline(keptRules, keptBanned, anchorText);
  }
  if (countChars(markdown) > MAX_BASELINE_CHARS) {
    throw new Error(`风格基线无法压缩到 ${MAX_BASELINE_CHARS} 字以内（当前 ${countChars(markdown)} 字），请缩短章节号或手工维护基线。`);
  }
  return markdown;
}

// ---------------------------------------------------------------------------
// Pre-write brief
// ---------------------------------------------------------------------------

function collectMentionedChapters(text) {
  const mentionRe = /ch(\d+)(?!\d)|第\s*(\d+)\s*章/gi;
  const mentions = new Set();
  let match;
  while ((match = mentionRe.exec(String(text ?? '')))) {
    const value = Number.parseInt(match[1] ?? match[2], 10);
    if (Number.isFinite(value)) mentions.add(value);
  }
  return mentions;
}

/** 0 = file-name hit, 1 = title or opening hit, 2 = body-only mention. */
function outlineMatchRank(file, chapterNo) {
  const filePath = String(file.path ?? '');
  const fileName = filePath.split(/[\\/]/).pop() ?? '';
  if (collectMentionedChapters(fileName).has(chapterNo)) return 0;
  const content = String(file.content ?? '');
  const headings = content.match(/^\s{0,3}#{1,6}\s+.*$/gm) ?? [];
  const frontmatterTitle = /^\s*title\s*:\s*.+$/im.exec(content)?.[0] ?? '';
  const titleText = `${frontmatterTitle}\n${headings.join('\n')}`;
  const openingText = content.replace(/^\s+/, '').slice(0, 160);
  if (collectMentionedChapters(titleText).has(chapterNo)
    || collectMentionedChapters(openingText).has(chapterNo)) return 1;
  return 2;
}

/**
 * Pick up to 3 outline files for one chapter. `files` items: { path, content }.
 * Priority: filename/path hit > title/opening hit > body mention > global
 * outlines with no chapter mentions. Results are de-duplicated by path after
 * ranking, so the best-ranked copy of a path wins.
 */
export function findOutlinesForChapter(files, chapterNo) {
  const normalized = (Array.isArray(files) ? files : []).map((file, index) => ({
    file,
    index,
    mentions: collectMentionedChapters(`${file.path ?? ''}\n${file.content ?? ''}`),
  }));
  const specific = normalized
    .filter((item) => item.mentions.has(chapterNo))
    .map((item) => ({ ...item, rank: outlineMatchRank(item.file, chapterNo) }));
  const candidates = specific.length
    ? specific
    : normalized.filter((item) => item.mentions.size === 0).map((item) => ({ ...item, rank: 3 }));
  candidates.sort((a, b) => a.rank - b.rank || a.index - b.index);
  const seen = new Set();
  const out = [];
  for (const item of candidates) {
    const key = String(item.file.path ?? '').replace(/\\/g, '/');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item.file);
    if (out.length >= 3) break;
  }
  return out;
}

function outlineDisplayPath(path) {
  return path.replace(/\\/g, '/').replace(/^\.?\/?novel\/outline\//, '');
}

export function composeOutlineText(outlineFiles, chapterNo) {
  const selected = findOutlinesForChapter(outlineFiles, chapterNo).slice(0, 3);
  if (!selected.length) return '（未找到与本章对应的大纲；按风格基线写，写前请核对细纲。）';
  return selected
    .map((file) => `### ${outlineDisplayPath(file.path)}\n${String(file.content).trim()}`)
    .join('\n');
}

/** Compose a brief that is guaranteed to be ≤600 characters. */
export function buildBrief({ baseline, outline, targetLabel }) {
  const baselineText = String(baseline ?? '').trim();
  const outlineText = String(outline ?? '').trim();
  const header = `写前简报｜${targetLabel}\n【风格基线】\n`;
  const divider = '\n【本章大纲】\n';
  const overhead = countChars(header) + countChars(divider);
  const budget = Math.max(0, MAX_BRIEF_CHARS - overhead);
  const baselineLen = countChars(baselineText);
  const outlineLen = countChars(outlineText);
  const maxOutline = Math.min(outlineLen, Math.floor(budget * 0.45));
  const baselineTake = Math.min(baselineLen, budget - maxOutline);
  const outlineTake = Math.min(outlineLen, budget - baselineTake);
  const b = truncateChars(baselineText, baselineTake);
  const o = truncateChars(outlineText, outlineTake);
  let brief = `${header}${b.text}${divider}${o.text}`;
  if (countChars(brief) > MAX_BRIEF_CHARS) {
    brief = truncateChars(brief, MAX_BRIEF_CHARS).text;
  }
  return {
    brief,
    chars: countChars(brief),
    truncated: { baseline: b.truncated, outline: o.truncated },
  };
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

function previewSuggestion(hit) {
  if (hit.dialogueProtected) return '（对白内命中：仅提示，不改写对白；请人工决定是否调整人物口吻）';
  if (isEmptyOrPunctuation(hit.suggestion)) return '（删去本句｜需人工确认）';
  if (hit.autoApplicable === false) return '（建议人工改写：未找到安全的自动替换）';
  return hit.suggestion;
}

export function formatCheckReport({ fileLabel, state, analysis, requestedWrite, written, backupLabel, appliedCount }) {
  const mode = requestedWrite ? '写回' : '预览（未写回）';
  const lines = [
    `文风延续：${state}`,
    `检查章节：${fileLabel}`,
    `模式：${mode}`,
    `扫描 ${analysis.paragraphCount} 段、${analysis.sentenceCount} 句；命中 ${analysis.hits.length} 句；已启用禁语 ${analysis.bannedTerms.length} 条。`,
  ];
  if (!analysis.hits.length) {
    lines.push('未命中：没有需要定位或改写的句子。');
    return lines.join('\n');
  }
  const shown = analysis.hits.slice(0, MAX_REPORT_HITS);
  const hidden = analysis.hits.length - shown.length;
  for (const hit of shown) {
    lines.push(
      '',
      `【第${hit.sentenceNo}句｜第${hit.paragraphNo}段｜第${hit.lineIndex + 1}行】${hit.categories.join('；')}`,
      `原句：${hit.original}`,
      `建议：${previewSuggestion(hit)}`,
    );
  }
  if (hidden > 0) {
    lines.push('');
    lines.push(`仅展示前 ${MAX_REPORT_HITS} 条；共命中 ${analysis.hits.length} 句，未展示 ${hidden} 句。`);
  }
  lines.push('');
  if (!requestedWrite) {
    lines.push('仅预览：原稿一个字未改。需要写回时，请再次调用 voice_check_chapter 并显式传 write: true。');
  } else if (written) {
    lines.push(`已先备份原稿：${backupLabel}`);
    const count = Number.isFinite(appliedCount)
      ? appliedCount
      : analysis.hits.filter((hit) => (
        hit.autoApplicable !== false
        && hit.suggestion !== ''
        && hit.suggestion !== hit.original
      )).length;
    if (hidden > 0) {
      lines.push(`已写回：按全部命中句处理，共自动应用 ${count} 句；报告仅展示前 ${MAX_REPORT_HITS} 条，未展示 ${hidden} 句命中。未命中段落保持原样。`);
    } else {
      lines.push(`已写回：共自动应用 ${count} 句；仅可自动替换的命中句发生变化，未命中段落保持原样。`);
    }
  } else {
    lines.push('未写回：没有可自动应用的替换（或替换后与原稿相同）。');
  }
  return lines.join('\n');
}

export function formatBaselineReport({ text, fileLabel, chapterLabels }) {
  const b = text.match(/^##\s*具体写法\s*$([\s\S]*?)^##\s*禁语/m);
  const bannedCount = extractBannedTerms(text).length;
  const ruleCount = b ? (b[1].match(/^\s*[-*+]\s+/gm) ?? []).length : 0;
  return [
    `已更新风格基线：${fileLabel}`,
    `来源章节：${chapterLabels.join('、')}`,
    `当前基线 ${countChars(text)} 字（上限 ${MAX_BASELINE_CHARS} 字）｜具体写法 ${ruleCount} 条｜禁语与套话 ${bannedCount} 条｜叙事锚点 1 条。`,
    '仅在显式调用 voice_update_baseline 时才会重写此文件；平时只读，可随时手工编辑。',
  ].join('\n');
}

export const _internals = {
  splitLines,
  visibleChars,
  measureChapter,
  aggregateStats,
  cleanupPunctuation,
  rewriteNegation,
};
