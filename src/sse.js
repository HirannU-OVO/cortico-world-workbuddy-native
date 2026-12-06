import { EventDecoder } from 'cortico/providers/transport/response-http.ts';
import { ChatResponseAssembly } from 'cortico/providers/transport/response-assembly.ts';
import { DsmlStreamBuffer } from './vendor/dsml-recovery.js';
import { declaredTools } from './vendor/body.js';
import { WorkBuddyError, failure, isErrorEnvelope } from './errors.js';
import { abortable } from './async.js';
import { parseToolArgs } from './tool-args.js';

const irreversible = (event) => ['response.output_text.delta', 'response.refusal.delta',
  'response.function_call_arguments.delta'].includes(event.type) ||
  (event.type === 'response.output_item.added' && event.item.type === 'function_call');

export class ChatStream {
  constructor(request, bodyJson, { onEvent, signal, maxBytes = 16 * 1024 * 1024, idleMs = 120_000 } = {}) {
    this.assembly = new ChatResponseAssembly(request);
    const tools = declaredTools(bodyJson);
    this.dsml = new DsmlStreamBuffer({
      declaredNames: tools?.names ?? new Set(),
      acceptedParameters: tools?.acceptedParameters,
      requiredParameters: tools?.requiredParameters,
      pinnedToolName: tools?.pinnedToolName,
    });
    this.onEvent = onEvent;
    this.signal = signal;
    this.maxBytes = maxBytes;
    this.idleMs = idleMs;
    this.committed = false;
    this.nativeCalls = false;
    this.nativeTools = new Map();
    this.schemas = new Map((request.tools ?? []).filter((tool) => tool.type === 'function' && tools?.names?.has(tool.name))
      .map((tool) => [tool.name, tool.parameters ?? {}]));
    this.recovered = [];
    this.usage = {};
    this.credit = null;
    this.finishReason = null;
    this.bytes = 0;
    this.characters = 0;
    this.characterLimit = Math.min(8 * 1024 * 1024, (request.max_output_tokens ?? 32768) * 12);
  }
  forward = (event) => {
    if (irreversible(event)) this.committed = true;
    if (typeof event.delta === 'string') this.characters += event.delta.length;
    if (this.characters > this.characterLimit) throw new WorkBuddyError('protocol');
    if (this.signal?.aborted) throw new WorkBuddyError('cancelled');
    try { this.onEvent?.(event); }
    catch { throw new WorkBuddyError('callback'); }
  };
  push(payload) { this.assembly.feed(payload, this.forward); }
  normalizeCalls(calls) {
    return calls.map((call, index) => {
      if (!this.schemas.has(call.name)) throw new WorkBuddyError('protocol');
      const parsed = parseToolArgs(call.arguments, this.schemas.get(call.name));
      if (parsed === null) throw new WorkBuddyError('protocol');
      return { index, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(parsed) } };
    });
  }
  text(outcome) {
    if (outcome.calls && !this.nativeCalls) this.recovered.push(...outcome.calls);
    if (outcome.text) this.push({ choices: [{ index: 0, delta: { content: outcome.text }, finish_reason: null }] });
  }
  frame(payload, headers) {
    if (!payload.trim()) return false;
    if (payload.trim() === '[DONE]') return true;
    let chunk;
    try { chunk = JSON.parse(payload); } catch { throw new WorkBuddyError('protocol'); }
    if (chunk.model !== undefined) {
      if (typeof chunk.model !== 'string' || !chunk.model || chunk.model.length > 256 ||
          (this.reportedModel && this.reportedModel !== chunk.model)) throw new WorkBuddyError('protocol');
      this.reportedModel = chunk.model;
    }
    if (isErrorEnvelope(chunk)) throw failure({ status: 200, body: chunk, headers });
    if (!Array.isArray(chunk.choices) && !chunk.usage && chunk.credit === undefined) throw new WorkBuddyError('protocol');
    if (Array.isArray(chunk.choices) && chunk.choices.length > 1) throw new WorkBuddyError('protocol');
    if (typeof chunk.credit === 'number' && Number.isFinite(chunk.credit)) this.credit = chunk.credit;
    if (chunk.usage) {
      // PLAN-v3 §3.3/8.1: ChatResponseAssembly replaces usage, so merge split meters before feeding.
      const previous = this.usage;
      this.usage = { ...previous, ...chunk.usage };
      for (const key of ['prompt_tokens_details', 'completion_tokens_details']) {
        if (previous[key] || chunk.usage[key]) this.usage[key] = { ...previous[key], ...chunk.usage[key] };
      }
      chunk = { ...chunk, usage: this.usage };
    }
    const choice = chunk.choices?.[0];
    if (!choice) { this.push(chunk); return false; }
    if (choice.index !== undefined && choice.index !== 0) throw new WorkBuddyError('protocol');
    const delta = choice.delta ?? {};
    if (delta.tool_calls?.length) {
      this.nativeCalls = true;
      this.recovered = [];
      this.dsml.standDown();
      for (const call of delta.tool_calls) {
        if (!Number.isInteger(call.index) || call.index < 0 || call.index > 127) throw new WorkBuddyError('protocol');
        if (call.function?.arguments !== undefined && typeof call.function.arguments !== 'string') {
          throw new WorkBuddyError('protocol');
        }
        const saved = this.nativeTools.get(call.index) ?? { id: call.id, name: call.function?.name, arguments: '' };
        if ((call.id && saved.id && call.id !== saved.id) ||
            (call.function?.name && saved.name && call.function.name !== saved.name)) throw new WorkBuddyError('protocol');
        saved.id ??= call.id;
        saved.name ??= call.function?.name;
        saved.arguments += call.function?.arguments ?? '';
        this.nativeTools.set(call.index, saved);
      }
    }
    if (choice.finish_reason) this.finishReason = choice.finish_reason;
    // Buffer argument fragments until complete, so canonical deltas/done/final all agree.
    // Core eagerly dispatches output_item.done; normalization must happen before that event.
    const clean = { ...delta };
    delete clean.content;
    delete clean.tool_calls;
    this.push({ ...chunk, choices: [{ ...choice, delta: clean, finish_reason: null }] });
    if (delta.content !== undefined && delta.content !== null) {
      if (typeof delta.content !== 'string') throw new WorkBuddyError('protocol');
      this.text(this.dsml.add(delta.content));
    }
    return false;
  }
  async consume(response) {
    if (!response.body || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
      throw new WorkBuddyError('protocol', { status: response.status });
    }
    let reader;
    try { reader = response.body.getReader(); } catch { throw new WorkBuddyError('protocol'); }
    const utf8 = new TextDecoder('utf-8', { fatal: true });
    const frames = new EventDecoder();
    let carriage = false;
    const normalize = (text, last = false) => {
      // SSE permits CR, LF and CRLF, including a CR/LF split across packets.
      let out = '';
      for (const char of text) {
        if (carriage) { out += '\n'; carriage = false; if (char === '\n') continue; }
        if (char === '\r') carriage = true;
        else out += char;
      }
      if (last && carriage) { out += '\n'; carriage = false; }
      return out;
    };
    const controller = new AbortController();
    const signal = this.signal ? AbortSignal.any([this.signal, controller.signal]) : controller.signal;
    let timer;
    let terminal = false;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new DOMException('Idle SSE', 'TimeoutError')), this.idleMs);
    };
    try {
      arm();
      while (!terminal) {
        let packet;
        try { packet = await abortable(reader.read(), signal); }
        catch (error) {
          if (error instanceof WorkBuddyError) throw error;
          throw new WorkBuddyError('network');
        }
        const { value, done } = packet;
        if (done) break;
        this.bytes += value.byteLength;
        if (this.bytes > this.maxBytes) throw new WorkBuddyError('protocol');
        arm();
        for (const payload of frames.feed(normalize(utf8.decode(value, { stream: true })))) {
          if (this.frame(payload, response.headers)) { terminal = true; break; }
        }
      }
      // EventDecoder has no EOF method in 0.2.28; an explicit separator flushes its tail once.
      if (!terminal) {
        for (const payload of frames.feed(normalize(utf8.decode(), true) + '\n\n')) {
          if (this.frame(payload, response.headers)) break;
        }
      }
      if (signal.aborted) throw new WorkBuddyError('cancelled');
      if (!this.finishReason) throw new WorkBuddyError('protocol');
      this.text(this.dsml.flush());
      if (this.nativeCalls) {
        const rows = [...this.nativeTools.entries()].sort(([a], [b]) => a - b);
        if (rows.some(([index, call], expected) => index !== expected || !call.id || !call.name)) throw new WorkBuddyError('protocol');
        this.push({ choices: [{ index: 0, delta: { tool_calls: this.normalizeCalls(rows.map(([, call]) => call)) } }] });
      } else if (this.recovered.length) {
        this.push({ choices: [{ index: 0, delta: { tool_calls: this.normalizeCalls(this.recovered) } }] });
      }
      const reason = this.recovered.length && !this.nativeCalls && this.finishReason === 'stop'
        ? 'tool_calls' : this.finishReason;
      this.push({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });
      const result = this.assembly.finish(this.forward);
      if (!result.output.length) throw new WorkBuddyError('protocol');
      return result;
    } catch (error) {
      if (error instanceof WorkBuddyError) throw error;
      throw new WorkBuddyError('protocol');
    } finally {
      clearTimeout(timer);
      // PLAN-v3 §3.3: release/cancel on success, malformed frames, caller abort and timeout alike.
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  snapshot() { return this.assembly.snapshot(); }
  meters() {
    const meters = this.assembly.meters();
    if (this.credit !== null) meters.details = { ...meters.details, workbuddyCredit: { quantity: this.credit, unit: 'credit' } };
    return meters;
  }
}
