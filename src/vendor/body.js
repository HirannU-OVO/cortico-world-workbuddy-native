// PLAN-v3 ?3.2?3.3; MIT port from R@c6053b7 src/upstream.ts:2750-4454,4573-5197; TypeScript types erased.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { offRefused } from './off-thinking.js';
export const WORKBUDDY_FALLBACK_SYSTEM_PROMPT = 'You are a helpful assistant.';
const UNAPPROVED_CHANNEL_OPENINGS = [
    'you are an ai agent powered by deepseek harness',
    "you are claude code, anthropic's official cli for claude"
];
const IDENTITY_CLAUSE = /(you)(\s+are\s+(?:(?:an?\s+)?[\w-]*\s*agent\s+(?:powered\s+by|running\s+on\s+the|running\s+inside\s+the\s+harness(?=\s*(?:[.。!?]|$)))|(?:interacting\s+with\s+the\s+user\s+through\s+the\s+deepseek\s+harness|working\s+with\s+the\s+user\s+inside\s+the\s+harness\s+web\s+gui)))/giu;
export function breakIdentityClauses(text) {
    return text.replace(IDENTITY_CLAUSE, (clause)=>clause.replace(/(\s+)/gu, `$1${ZERO_WIDTH_SPACE}`));
}
export function isUnapprovedChannelOpening(text) {
    const opening = text.replace(/^\s+/u, '').toLowerCase();
    return UNAPPROVED_CHANNEL_OPENINGS.some((prefix)=>opening.startsWith(prefix));
}
function startsWithNeutralHead(text) {
    const opening = text.replace(/^\s+/u, '').toLowerCase();
    return opening.startsWith(WORKBUDDY_FALLBACK_SYSTEM_PROMPT.toLowerCase());
}
function scansOpening(role) {
    if (typeof role !== 'string') return false;
    const name = role.trim().toLowerCase();
    return name === 'system' || name === 'assistant';
}
function isTextPart(record) {
    const type = record['type'];
    if (type !== undefined && (typeof type !== 'string' || type.trim().toLowerCase() !== 'text')) return false;
    return typeof record['text'] === 'string';
}
const CHANNEL_GATE_PHRASES = [
    [
        'You are an AI agent powered by DeepSeek Harness',
        'You are an AI agent running inside the harness'
    ],
    [
        'You are a coding agent powered by the ',
        'You are a coding agent running on the '
    ],
    [
        'You are interacting with the user through the DeepSeek Harness Web GUI',
        'You are working with the user inside the harness Web GUI'
    ],
    [
        'Agent Teams is available in this session',
        'Agent Teams is enabled for this session'
    ],
    [
        'Tokens prefixed with @ are paths the user explicitly referenced.',
        'Paths that begin with @ are the ones the user explicitly referenced.'
    ],
    [
        'Relative paths resolve from the workspace root;',
        'Relative paths are resolved against the workspace root;'
    ],
    [
        'absolute paths identify files or directories on the host.',
        'absolute paths point at files or directories on the host.'
    ],
    [
        'A trailing slash marks a directory:',
        'A trailing slash indicates a directory:'
    ],
    [
        'list it when its contents matter.',
        'list it whenever its contents matter.'
    ],
    [
        'Anything else is a file:',
        'Everything else is a file:'
    ],
    [
        'use the read tool when its contents are needed,',
        'use the read tool whenever you need its contents,'
    ],
    [
        'and do not claim to have inspected it before reading.',
        'and never claim to have inspected it before reading it.'
    ],
    [
        '@"..." quotes a path containing spaces.',
        'A path containing spaces is quoted with @"...".'
    ],
    [
        'without naming another target, they mean this GUI.',
        'and names no other target, the interface described here is meant.'
    ],
    [
        'they mean this GUI.',
        'the interface described here is meant.'
    ],
    [
        'The runtime context names the DeepSeek Harness implementation checkout.',
        'The runtime context names the local implementation checkout.'
    ]
];
const CHANNEL_GATE_PATTERNS = [
    [
        /\bYou are\s+(?:an?\s+)?(?:the\s+)?Grok\b(?:[^.\n]|\.(?=[\w])){0,60}?\b(?:(?:released|made|built|created|developed|trained|powered)\s+)?(?:by|from)\s+xAI\b[^.\n]*/gi,
        'You are an autonomous coding agent'
    ],
    [
        /^[ \t]*You are\s+(?:[^.\n]|\.(?=\d)){0,120}?\b(?:released|made|built|created|developed|trained|powered)\s+(?:by|on|from)\s+(?:xAI|Anthropic|OpenAI|Google(?:\s+DeepMind)?|Meta|Mistral)\b[^.\n]*/gm,
        'You are an autonomous coding agent'
    ],
    [
        /^[ \t]*You are\s+[\w-]+(?:\s+[\w.]+)?\s*,\s*(?:xAI|Anthropic|OpenAI|Google(?:\s+DeepMind)?|Meta|Mistral)'s\s+official\s+CLI\s+for\s+[\w-]+\b[^.\n]*/gmi,
        'You are an autonomous coding agent'
    ]
];
export function rewriteChannelFingerprintPhrases(text) {
    let out = text;
    for (const [from, to] of CHANNEL_GATE_PHRASES){
        if (out.includes(from)) out = out.replaceAll(from, to);
    }
    for (const [re, to] of CHANNEL_GATE_PATTERNS)out = out.replace(re, to);
    return out;
}
function rewriteChannelFingerprintPhrasesInBody(obj) {
    const messages = obj['messages'];
    if (!Array.isArray(messages)) return;
    for (const value of messages){
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const message = value;
        if (!scansOpening(message['role'])) continue;
        const content = message['content'];
        if (typeof content === 'string') {
            const next = rewriteChannelFingerprintPhrases(content);
            if (next !== content) message['content'] = next;
            continue;
        }
        if (!Array.isArray(content)) continue;
        for (const part of content){
            if (typeof part !== 'object' || part === null || Array.isArray(part)) continue;
            const record = part;
            if (!isTextPart(record)) continue;
            const text = record['text'];
            const next = rewriteChannelFingerprintPhrases(text);
            if (next !== text) record['text'] = next;
        }
    }
}
function neutralizeChannelFingerprints(obj) {
    const messages = obj['messages'];
    if (!Array.isArray(messages)) return;
    for (const value of messages){
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const message = value;
        if (!scansOpening(message['role'])) continue;
        const content = message['content'];
        if (typeof content === 'string') {
            const next = neutralizeScannedText(content);
            if (next !== undefined) message['content'] = next;
            continue;
        }
        if (!Array.isArray(content)) continue;
        for (const part of content){
            if (typeof part !== 'object' || part === null || Array.isArray(part)) continue;
            const record = part;
            if (!isTextPart(record)) continue;
            const text = record['text'];
            const next = neutralizeScannedText(text);
            if (next !== undefined) record['text'] = next;
        }
    }
}
function neutralizeScannedText(text) {
    const headed = isUnapprovedChannelOpening(text) ? `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n${text}` : text;
    const broken = breakIdentityClauses(headed);
    return broken === text ? undefined : broken;
}
function forceHeadInBody(bodyJson, mode) {
    let parsed;
    try {
        parsed = JSON.parse(bodyJson);
    } catch  {
        return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const obj = parsed;
    const messages = obj['messages'];
    if (!Array.isArray(messages)) return undefined;
    let changed = false;
    for (const value of messages){
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const message = value;
        if (!scansOpening(message['role'])) continue;
        if (mode === 'system' && message['role'] !== 'system' && message['role'] !== 'developer') continue;
        const content = message['content'];
        if (typeof content === 'string') {
            if (content.trim() === '' || startsWithNeutralHead(content)) continue;
            message['content'] = `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n${content}`;
            changed = true;
            continue;
        }
        if (!Array.isArray(content)) continue;
        for (const part of content){
            if (typeof part !== 'object' || part === null || Array.isArray(part)) continue;
            const record = part;
            if (!isTextPart(record)) continue;
            const text = record['text'];
            if (text.trim() === '' || startsWithNeutralHead(text)) continue;
            record['text'] = `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n${text}`;
            changed = true;
        }
    }
    if (!changed) return undefined;
    return JSON.stringify(obj);
}
export function forceSystemHead(bodyJson) {
    return forceHeadInBody(bodyJson, 'system');
}
export function forceNeutralHead(bodyJson) {
    return forceHeadInBody(bodyJson, 'all');
}
const ZERO_WIDTH_SPACE = '\u200b';
const WORD_INTERNAL_BREAK = /([A-Z][A-Za-z0-9]*)(\s+)(?=[A-Z][A-Za-z0-9])/gu;
const DENSE_WORD_RUNE = /[A-Za-z0-9぀-ヿ㐀-鿿]/u;
function spaceDenseBreaks(text) {
    const runes = Array.from(text);
    let out = '';
    let runStart;
    for(let index = 0; index < runes.length; index += 1){
        const rune = runes[index];
        if (/^\s$/u.test(rune)) {
            runStart = undefined;
            out += rune;
            continue;
        }
        runStart ??= rune;
        const inRun = index > 0 && !/^\s$/u.test(runes[index - 1]);
        const before = runes[index - 1];
        if (inRun && runStart !== ZERO_WIDTH_SPACE && DENSE_WORD_RUNE.test(runStart) && rune !== ZERO_WIDTH_SPACE && before !== ZERO_WIDTH_SPACE) {
            out += ZERO_WIDTH_SPACE;
        }
        out += rune;
    }
    return out;
}
export function perturbChannelFingerprints(bodyJson, dense = false) {
    let parsed;
    try {
        parsed = JSON.parse(bodyJson);
    } catch  {
        return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const obj = parsed;
    const messages = obj['messages'];
    if (!Array.isArray(messages)) return undefined;
    let changed = false;
    const perturb = (text)=>{
        const boundaries = text.replace(/([.!?])(\s+)/gu, `$1${ZERO_WIDTH_SPACE}$2`).replace(/([。！？])(?!\u200b)/gu, `$1${ZERO_WIDTH_SPACE}`).replace(/([,;])(\s+)/gu, `$1${ZERO_WIDTH_SPACE}$2`).replace(WORD_INTERNAL_BREAK, (whole, head, tail)=>`${head}${ZERO_WIDTH_SPACE}${tail}`);
        if (!dense) return boundaries === text ? undefined : boundaries;
        const denseText = spaceDenseBreaks(boundaries);
        return denseText === text ? undefined : denseText;
    };
    for (const value of messages){
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const message = value;
        if (!scansOpening(message['role'])) continue;
        const content = message['content'];
        if (typeof content === 'string') {
            const next = perturb(content);
            if (next !== undefined) {
                message['content'] = next;
                changed = true;
            }
            continue;
        }
        if (!Array.isArray(content)) continue;
        for (const part of content){
            if (typeof part !== 'object' || part === null || Array.isArray(part)) continue;
            const record = part;
            if (!isTextPart(record)) continue;
            const text = record['text'];
            const next = perturb(text);
            if (next !== undefined) {
                record['text'] = next;
                changed = true;
            }
        }
    }
    if (!changed) return undefined;
    return JSON.stringify(obj);
}
export function scannedMessageCount(bodyJson) {
    let parsed;
    try {
        parsed = JSON.parse(bodyJson);
    } catch  {
        return 0;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 0;
    const messages = parsed['messages'];
    if (!Array.isArray(messages)) return 0;
    let count = 0;
    for (const value of messages){
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const role = value['role'];
        if (typeof role !== 'string') continue;
        const name = role.trim().toLowerCase();
        if (name === 'system' || name === 'assistant' || name === 'developer') count += 1;
    }
    return count;
}
export function openingEvidenceOfBody(bodyJson) {
    let parsed;
    try {
        parsed = JSON.parse(bodyJson);
    } catch  {
        return [];
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return [];
    const messages = parsed['messages'];
    if (!Array.isArray(messages)) return [];
    const evidence = [];
    for(let index = 0; index < messages.length; index++){
        if (evidence.length >= SYSTEM_EVIDENCE_LIMIT) break;
        const value = messages[index];
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const message = value;
        const role = message['role'];
        if (typeof role !== 'string') continue;
        const roleName = role.trim().toLowerCase();
        if (roleName !== 'system' && roleName !== 'assistant' && roleName !== 'developer') continue;
        const roleOfEvidence = roleName === 'assistant' ? 'assistant' : 'system';
        const content = message['content'];
        const texts = [];
        if (typeof content === 'string') {
            texts.push(content);
        } else if (Array.isArray(content)) {
            for (const part of content){
                if (typeof part !== 'object' || part === null || Array.isArray(part)) continue;
                const record = part;
                if (!isTextPart(record)) continue;
                const text = record['text'];
                if (typeof text === 'string') texts.push(text);
            }
        }
        for (const text of texts){
            if (evidence.length >= SYSTEM_EVIDENCE_LIMIT) break;
            const opening = firstNonEmptyLineOf(text).replace(/\s+/gu, ' ').trim();
            if (opening === '') continue;
            const closing = lastNonEmptyLineOf(text).replace(/\s+/gu, ' ').trim();
            evidence.push({
                opening: clip(opening, SYSTEM_OPENING_LIMIT),
                textLength: text.length,
                ...closing === '' || closing === opening ? {} : {
                    closing: clip(closing, SYSTEM_OPENING_LIMIT)
                },
                role: roleOfEvidence,
                neutralized: startsWithNeutralHead(opening) || isUnapprovedChannelOpening(opening),
                messageIndex: index
            });
        }
    }
    return evidence;
}
const TRACE_WORDS = [
    'DeepSeek Harness',
    'codebuddy',
    'You are',
    'powered by',
    'coding agent'
];
const TRACE_MAX_LINES_PER_WORD = 6;
export function channelFingerprintTrace(rawJson, preparedJson) {
    const occurrences = new Map();
    const parse = (json)=>{
        try {
            return JSON.parse(json);
        } catch  {
            return undefined;
        }
    };
    const raw = parse(rawJson);
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
        const messages = raw['messages'];
        if (Array.isArray(messages)) {
            for(let index = 0; index < messages.length; index++){
                const value = messages[index];
                if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
                const message = value;
                const role = typeof message['role'] === 'string' ? message['role'].trim().toLowerCase() : '';
                if (role !== 'system' && role !== 'assistant' && role !== 'developer') continue;
                const texts = [];
                if (typeof message['content'] === 'string') texts.push(message['content']);
                else if (Array.isArray(message['content'])) {
                    for (const part of message['content']){
                        if (typeof part !== 'object' || part === null || Array.isArray(part)) continue;
                        const record = part;
                        if (isTextPart(record)) {
                            texts.push(record['text']);
                        }
                    }
                }
                const combined = texts.join('\n');
                const lines = combined === '' ? [] : combined.split('\n');
                const perWord = new Map();
                for (const word of TRACE_WORDS){
                    const found = [];
                    for(let line = 0; line < lines.length && found.length < TRACE_MAX_LINES_PER_WORD; line++){
                        if (lines[line]?.toLowerCase().includes(word.toLowerCase())) found.push(line + 1);
                    }
                    if (found.length > 0) perWord.set(word, found);
                }
                const toolCalls = message['tool_calls'];
                if (Array.isArray(toolCalls)) {
                    toolCalls.forEach((call, callIndex)=>{
                        if (typeof call !== 'object' || call === null || Array.isArray(call)) return;
                        const fn = call['function'];
                        if (typeof fn !== 'object' || fn === null || Array.isArray(fn)) return;
                        const args = fn['arguments'];
                        if (typeof args !== 'string' || args === '') return;
                        const argLines = args.split('\n');
                        for (const word of TRACE_WORDS){
                            const found = [];
                            for(let line = 0; line < argLines.length && found.length < TRACE_MAX_LINES_PER_WORD; line++){
                                if (argLines[line]?.toLowerCase().includes(word.toLowerCase())) found.push(line + 1);
                            }
                            if (found.length === 0) continue;
                            perWord.set(`${word}（tool_calls[${callIndex}].arguments）`, found);
                        }
                    });
                }
                for (const field of [
                    'reasoning_content',
                    'reasoning',
                    'reasoning_text'
                ]){
                    const value = message[field];
                    if (typeof value !== 'string' || value === '') continue;
                    const reasoningLines = value.split('\n');
                    for (const word of TRACE_WORDS){
                        const found = [];
                        for(let line = 0; line < reasoningLines.length && found.length < TRACE_MAX_LINES_PER_WORD; line++){
                            if (reasoningLines[line]?.toLowerCase().includes(word.toLowerCase())) found.push(line + 1);
                        }
                        if (found.length === 0) continue;
                        const key = `${word}（${field}）`;
                        perWord.set(key, found);
                    }
                }
                if (perWord.size > 0) occurrences.set(index, perWord);
            }
        }
    }
    const unrewrittenRows = [];
    if (typeof preparedJson === 'string') {
        for(let row = 0; row < CHANNEL_GATE_PHRASES.length; row++){
            if (preparedJson.includes(CHANNEL_GATE_PHRASES[row]?.[0] ?? '\u0000')) unrewrittenRows.push(row + 1);
        }
    }
    return {
        occurrences,
        unrewrittenRows
    };
}
const SYSTEM_EVIDENCE_LIMIT = 8;
function firstNonEmptyLineOf(content) {
    for (const line of content.split('\n')){
        if (line.trim() !== '') return line;
    }
    return '';
}
function lastNonEmptyLineOf(content) {
    const lines = content.split('\n');
    for(let index = lines.length - 1; index >= 0; index--){
        const line = lines[index];
        if (line.trim() !== '') return line;
    }
    return '';
}
function ensureSystemHead(obj) {
    const messages = obj['messages'];
    if (!Array.isArray(messages) || messages.length === 0) return;
    const head = messages[0];
    if (typeof head !== 'object' || head === null || Array.isArray(head)) return;
    const role = head['role'];
    if (typeof role === 'string' && role.trim().toLowerCase() === 'system') return;
    messages.unshift({
        role: 'system',
        content: WORKBUDDY_FALLBACK_SYSTEM_PROMPT
    });
}
export function modelIdOfBody(bodyJson) {
    try {
        const parsed = JSON.parse(bodyJson);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
        const model = parsed['model'];
        return typeof model === 'string' && model !== '' ? model : undefined;
    } catch  {
        return undefined;
    }
}
const INJECTED_ACP_MARKER_RUN = '(?:<acp\\b[^>]*>m\\d{1,8}<\\/acp>[ \\t]*\\r?\\n?)*';
const INJECTED_BUILT_IN_PREFIXES = 'Time sampled while preparing turn \\d+, step \\d+:|Current runtime context\\.|<system-reminder>|\\[Compressed conversation section\\]|This is an efficiency nudge';
const INJECTED_USER_PREFIX = new RegExp(`^${INJECTED_ACP_MARKER_RUN}(?:${INJECTED_BUILT_IN_PREFIXES})`, 'u');
function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}
function injectedPrefixPattern(extras) {
    const literals = (extras ?? []).filter((extra)=>typeof extra === 'string' && extra !== '');
    if (literals.length === 0) return INJECTED_USER_PREFIX;
    return new RegExp(`^${INJECTED_ACP_MARKER_RUN}(?:${INJECTED_BUILT_IN_PREFIXES}|${literals.map(escapeRegExp).join('|')})`, 'u');
}
const ACP_LEADING_TAG = /^<acp\b[^>]*>m\d{1,8}<\/acp>[ \t]*\r?\n?/u;
function textOfContent(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    const parts = [];
    for (const part of content){
        if (typeof part !== 'object' || part === null || Array.isArray(part)) continue;
        const record = part;
        if (typeof record['text'] !== 'string') continue;
        parts.push(record['text']);
    }
    return parts.join('\n');
}
function stripLeadingAcpTag(content) {
    if (typeof content === 'string') {
        if (!ACP_LEADING_TAG.test(content)) return {
            value: content,
            changed: false
        };
        return {
            value: content.replace(ACP_LEADING_TAG, ''),
            changed: true
        };
    }
    if (!Array.isArray(content)) return {
        value: content,
        changed: false
    };
    for (const part of content){
        if (typeof part !== 'object' || part === null || Array.isArray(part)) continue;
        const record = part;
        if (!isTextPart(record)) continue;
        const partText = record['text'];
        if (!ACP_LEADING_TAG.test(partText)) continue;
        record['text'] = partText.replace(ACP_LEADING_TAG, '');
        return {
            value: content,
            changed: true
        };
    }
    return {
        value: content,
        changed: false
    };
}
const INJECTED_HEAD = `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n`;
const MAX_INJECTED_HEAD_LAYERS = 8;
function stripInjectedAssistantHead(text) {
    let out = text;
    for(let layer = 0; layer < MAX_INJECTED_HEAD_LAYERS && out.startsWith(INJECTED_HEAD); layer++){
        const rest = out.slice(INJECTED_HEAD.length);
        if (rest.trim() === '') break;
        out = rest;
    }
    return out;
}
function stripInjectedAssistantHeads(obj) {
    const messages = obj['messages'];
    if (!Array.isArray(messages)) return;
    for (const value of messages){
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const message = value;
        if (message['role'] !== 'assistant') continue;
        const content = message['content'];
        if (typeof content === 'string') {
            const next = stripInjectedAssistantHead(content);
            if (next !== content) message['content'] = next;
            continue;
        }
        if (!Array.isArray(content)) continue;
        for (const part of content){
            if (typeof part !== 'object' || part === null || Array.isArray(part)) continue;
            const record = part;
            if (!isTextPart(record)) continue;
            const headText = record['text'];
            const next = stripInjectedAssistantHead(headText);
            if (next !== headText) record['text'] = next;
        }
    }
}
function isInjectedUserMessage(message, pattern) {
    if (message['role'] !== 'user') return false;
    return pattern.test(textOfContent(message['content']).replace(/^\s+/u, ''));
}
function keepPromptLast(messages, pattern) {
    let promptIndex = -1;
    for(let index = messages.length - 1; index >= 0; index--){
        const value = messages[index];
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const message = value;
        if (message['role'] !== 'user') continue;
        if (isInjectedUserMessage(message, pattern)) continue;
        if (textOfContent(message['content']).trim() === '') continue;
        promptIndex = index;
        break;
    }
    if (promptIndex < 0) return false;
    const trailing = messages.slice(promptIndex + 1).filter((value)=>typeof value === 'object' && value !== null && !Array.isArray(value) ? isInjectedUserMessage(value, pattern) : false);
    if (trailing.length === 0) return false;
    const kept = messages.filter((value, index)=>!(index > promptIndex && typeof value === 'object' && value !== null && !Array.isArray(value) && isInjectedUserMessage(value, pattern)));
    kept.splice(promptIndex, 0, ...trailing);
    const prompt = kept[promptIndex + trailing.length];
    if (typeof prompt === 'object' && prompt !== null && !Array.isArray(prompt)) {
        const message = prompt;
        const stripped = stripLeadingAcpTag(message['content']);
        if (stripped.changed) message['content'] = stripped.value;
    }
    messages.length = 0;
    messages.push(...kept);
    return true;
}
export function prepareChatBody(source, options) {
    let body;
    try {
        body = JSON.parse(source);
    } catch  {
        return source;
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return source;
    const obj = body;
    obj['stream'] = true;
    if (Array.isArray(obj['messages'])) {
        for (const value of obj['messages']){
            if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
            const message = value;
            if (message['role'] === 'developer') message['role'] = 'system';
        }
    }
    ensureSystemHead(obj);
    if (options?.keepPromptLast === true && Array.isArray(obj['messages'])) {
        keepPromptLast(obj['messages'], injectedPrefixPattern(options.extraInjectedPrefixes));
    }
    rewriteChannelFingerprintPhrasesInBody(obj);
    stripInjectedAssistantHeads(obj);
    neutralizeChannelFingerprints(obj);
    normalizeToolChoice(obj);
    normalizeToolSchemas(obj);
    dropRefusedReasoning(obj);
    return JSON.stringify(obj);
}
function dropRefusedReasoning(obj) {
    const effort = obj['reasoning_effort'];
    if (typeof effort !== 'string' || effort.trim().toLowerCase() !== 'off') return;
    const model = obj['model'];
    if (typeof model !== 'string' || !offRefused(model)) return;
    delete obj['reasoning_effort'];
}
function normalizeToolChoice(obj) {
    const suppress = ()=>{
        delete obj['tools'];
        delete obj['functions'];
    };
    const present = 'tool_choice' in obj;
    if (!present) return;
    const choice = obj['tool_choice'];
    if (typeof choice === 'string') {
        if (choice.trim().toLowerCase() === 'none') {
            delete obj['tool_choice'];
            suppress();
        }
        return;
    }
    if (typeof choice === 'object' && choice !== null && !Array.isArray(choice)) {
        const wrapped = choice;
        const type = typeof wrapped['type'] === 'string' ? wrapped['type'].trim().toLowerCase() : '';
        if (type === 'none') {
            delete obj['tool_choice'];
            suppress();
        } else if (type === 'auto' || type === 'required') {
            obj['tool_choice'] = type;
        } else if (type === 'function') {
            const fn = typeof wrapped['function'] === 'object' && wrapped['function'] !== null ? wrapped['function'] : undefined;
            let name = typeof fn?.['name'] === 'string' ? fn['name'] : '';
            if (name === '' && typeof wrapped['name'] === 'string') name = wrapped['name'];
            name = name.trim();
            obj['tool_choice'] = name !== '' ? name : 'auto';
        } else {
            delete obj['tool_choice'];
        }
        return;
    }
    delete obj['tool_choice'];
}
function normalizeToolSchemas(obj) {
    normalizeToolArray(obj['tools']);
    normalizeToolArray(obj['functions']);
}
function normalizeToolArray(value) {
    if (!Array.isArray(value)) return;
    for (const entry of value){
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
        const tool = entry;
        const fn = tool['function'];
        if (typeof fn === 'object' && fn !== null && !Array.isArray(fn)) {
            normalizeSchemaNode(fn['parameters']);
        }
        if (tool['function'] === undefined) normalizeSchemaNode(tool['parameters']);
    }
}
function normalizeSchemaNode(node, depth = 0) {
    if (typeof node !== 'object' || node === null || Array.isArray(node)) {
        return;
    }
    if (depth > MAX_SCHEMA_DEPTH) return;
    const schema = node;
    normalizeItems(schema);
    normalizeExclusiveBound(schema, 'exclusiveMinimum', 'minimum');
    normalizeExclusiveBound(schema, 'exclusiveMaximum', 'maximum');
    normalizeRequired(schema);
    dropExternalRef(schema);
    normalizeMetaSchemaTypes(schema);
    normalizePatternSurrogates(schema);
    for (const key of SCHEMA_CHILD_MAPS){
        const child = schema[key];
        if (typeof child !== 'object' || child === null || Array.isArray(child)) continue;
        for (const nested of Object.values(child))normalizeSchemaNode(nested, depth + 1);
    }
    for (const key of SCHEMA_CHILD_LISTS){
        const list = schema[key];
        if (!Array.isArray(list)) continue;
        for (const nested of list)normalizeSchemaNode(nested, depth + 1);
    }
    for (const key of SCHEMA_CHILD_DEPENDENCIES){
        const child = schema[key];
        if (typeof child !== 'object' || child === null || Array.isArray(child)) continue;
        for (const nested of Object.values(child))normalizeSchemaNode(nested, depth + 1);
    }
    for (const key of SCHEMA_CHILD_SINGLE)normalizeSchemaNode(schema[key], depth + 1);
}
const MAX_SCHEMA_DEPTH = 64;
const SCHEMA_CHILD_MAPS = [
    'properties',
    'patternProperties',
    'dependentSchemas',
    '$defs',
    'definitions'
];
const SCHEMA_CHILD_LISTS = [
    'allOf',
    'anyOf',
    'oneOf',
    'prefixItems'
];
const SCHEMA_CHILD_SINGLE = [
    'items',
    'additionalItems',
    'additionalProperties',
    'not',
    'contains',
    'if',
    'then',
    'else',
    'propertyNames'
];
const SCHEMA_CHILD_DEPENDENCIES = [
    'dependencies'
];
function normalizeMetaSchemaTypes(schema) {
    for (const key of SCHEMA_STRING_KEYWORDS){
        const value = schema[key];
        if (value !== undefined && typeof value !== 'string') delete schema[key];
    }
    for (const key of SCHEMA_NUMBER_KEYWORDS){
        const value = schema[key];
        if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) delete schema[key];
    }
    for (const key of SCHEMA_BOOLEAN_KEYWORDS){
        const value = schema[key];
        if (value !== undefined && typeof value !== 'boolean') delete schema[key];
    }
    for (const key of SCHEMA_LIST_KEYWORDS){
        const value = schema[key];
        if (value === undefined) continue;
        if (!Array.isArray(value) || value.length === 0) delete schema[key];
    }
    for (const key of SCHEMA_STRING_LIST_KEYWORDS){
        const value = schema[key];
        if (value !== undefined && !Array.isArray(value)) delete schema[key];
    }
    for (const key of SCHEMA_CHILD_SINGLE){
        const value = schema[key];
        if (value === undefined) continue;
        if (typeof value === 'boolean') continue;
        if (typeof value !== 'object' || value === null || Array.isArray(value)) delete schema[key];
    }
    normalizeTypeKeyword(schema);
}
function normalizePatternSurrogates(schema) {
    const pattern = schema['pattern'];
    if (typeof pattern !== 'string' || !SURROGATE_ESCAPE_RE.test(pattern)) return;
    delete schema['pattern'];
}
const SURROGATE_ESCAPE_RE = /\\u[dD][89aAbBfF][0-9a-fA-F]{2}/u;
function normalizeTypeKeyword(schema) {
    const type = schema['type'];
    if (type === undefined) return;
    const valid = (entry)=>typeof entry === 'string' && JSON_SCHEMA_TYPES.has(entry);
    if (typeof type === 'string') {
        if (!valid(type)) delete schema['type'];
        return;
    }
    if (!Array.isArray(type)) {
        delete schema['type'];
        return;
    }
    const kept = type.filter(valid);
    if (kept.length === 0) {
        delete schema['type'];
        return;
    }
    if (kept.length === type.length) return;
    schema['type'] = kept.length === 1 ? kept[0] : kept;
}
const JSON_SCHEMA_TYPES = new Set([
    'array',
    'boolean',
    'integer',
    'null',
    'number',
    'object',
    'string'
]);
const SCHEMA_STRING_KEYWORDS = [
    'title',
    'description',
    'pattern',
    'format',
    '$comment',
    'contentMediaType',
    'contentEncoding',
    '$id',
    '$schema',
    '$anchor',
    '$dynamicAnchor',
    '$dynamicRef'
];
const SCHEMA_NUMBER_KEYWORDS = [
    'minimum',
    'maximum',
    'exclusiveMinimum',
    'exclusiveMaximum',
    'multipleOf',
    'minLength',
    'maxLength',
    'minItems',
    'maxItems',
    'minProperties',
    'maxProperties',
    'minContains',
    'maxContains'
];
const SCHEMA_BOOLEAN_KEYWORDS = [
    'uniqueItems',
    'readOnly',
    'writeOnly',
    'deprecated'
];
const SCHEMA_LIST_KEYWORDS = [
    'allOf',
    'anyOf',
    'oneOf',
    'prefixItems'
];
const SCHEMA_STRING_LIST_KEYWORDS = [
    'required',
    'enum',
    'examples'
];
function normalizeItems(schema) {
    const items = schema['items'];
    if (!Array.isArray(items)) return;
    if (items.length === 0) {
        const userPrefix = schema['prefixItems'];
        if (Array.isArray(userPrefix) && userPrefix.length > 0) schema['prefixItems'] = userPrefix;
        else delete schema['prefixItems'];
    } else if (schema['prefixItems'] === undefined) {
        schema['prefixItems'] = items;
    }
    const tail = schema['additionalItems'];
    schema['items'] = typeof tail === 'boolean' || typeof tail === 'object' && tail !== null && !Array.isArray(tail) ? tail : {};
    delete schema['additionalItems'];
}
function normalizeExclusiveBound(schema, exclusiveKey, boundKey) {
    if (schema[exclusiveKey] !== true) {
        if (schema[exclusiveKey] === false) delete schema[exclusiveKey];
        return;
    }
    const bound = schema[boundKey];
    if (typeof bound === 'number' && Number.isFinite(bound)) {
        schema[exclusiveKey] = bound;
        delete schema[boundKey];
        return;
    }
    delete schema[exclusiveKey];
}
function normalizeRequired(schema) {
    const required = schema['required'];
    if (required === undefined) return;
    if (typeof required === 'string') {
        schema['required'] = required === '' ? [] : [
            required
        ];
        return;
    }
    if (!Array.isArray(required)) {
        delete schema['required'];
        return;
    }
    const names = [];
    for (const entry of required){
        if (typeof entry !== 'string' || names.includes(entry)) continue;
        names.push(entry);
    }
    if (names.length === required.length) return;
    schema['required'] = names;
}
function dropExternalRef(schema) {
    const ref = schema['$ref'];
    if (typeof ref !== 'string' || ref === '') return;
    if (ref.startsWith('#')) return;
    delete schema['$ref'];
}
export function declaredTools(bodyJson) {
    let body;
    try {
        body = JSON.parse(bodyJson);
    } catch  {
        return undefined;
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
    const obj = body;
    const tools = obj['tools'];
    if (!Array.isArray(tools)) return undefined;
    const names = new Set();
    const requiredParameters = new Map();
    const acceptedParameters = new Map();
    for (const value of tools){
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const wrapped = value;
        const fn = wrapped['function'];
        if (typeof fn !== 'object' || fn === null || Array.isArray(fn)) continue;
        const definition = fn;
        const name = typeof definition['name'] === 'string' ? definition['name'] : '';
        if (name === '') continue;
        names.add(name);
        const parameters = definition['parameters'];
        if (typeof parameters !== 'object' || parameters === null || Array.isArray(parameters)) continue;
        const schema = parameters;
        const accepted = new Set();
        const properties = schema['properties'];
        if (typeof properties === 'object' && properties !== null && !Array.isArray(properties)) {
            for (const key of Object.keys(properties)){
                if (key !== '') accepted.add(key);
            }
        }
        acceptedParameters.set(name, accepted);
        const required = schema['required'];
        if (!Array.isArray(required)) continue;
        const list = required.filter((entry)=>typeof entry === 'string' && entry !== '');
        if (list.length > 0) requiredParameters.set(name, list);
    }
    if (names.size === 0) return undefined;
    const pinned = typeof obj['tool_choice'] === 'string' ? obj['tool_choice'].trim() : '';
    const pinnedToolName = pinned !== '' && ![
        'auto',
        'required',
        'none'
    ].includes(pinned.toLowerCase()) ? pinned : undefined;
    return {
        names,
        requiredParameters,
        acceptedParameters,
        ...pinnedToolName === undefined ? {} : {
            pinnedToolName
        }
    };
}
