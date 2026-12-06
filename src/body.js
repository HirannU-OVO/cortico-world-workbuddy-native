import { requestSpec, requestTools, nativeChatInput } from 'cortico/providers/transport/native-input.ts';
import { prepareChatBody, declaredTools } from './vendor/body.js';
import { WorkBuddyError } from './errors.js';

export { prepareChatBody, declaredTools };

export function effectiveRequest(request, options, entry) {
  // PLAN-v3 §3.3/6.1: ordinary forks use the saved current selection; diagnostics keep their draft.
  if (options.diagnostic) return { request: structuredClone(request), spec: requestSpec(request, options) };
  const spec = structuredClone(entry.spec ?? {});
  if (!spec.model) throw new WorkBuddyError('configuration');
  const effective = { ...request, model: spec.model, reasoning: { effort: spec.thinking ? spec.reasoningEffort : 'none' } };
  delete effective.temperature;
  delete effective.max_output_tokens;
  if (spec.temperature !== undefined) effective.temperature = spec.temperature;
  if (spec.maxTokens !== undefined) effective.max_output_tokens = spec.maxTokens;
  return { request: effective, spec };
}

function finalizeMessage(message, content, spec, keepThinking) {
  const out = { role: message.role, content };
  if (message.tool_call_id) out.tool_call_id = message.tool_call_id;
  if (message.tool_calls) out.tool_calls = message.tool_calls;
  if (keepThinking && spec.thinking && message.reasoning_content) out.reasoning_content = message.reasoning_content;
  return out;
}

function finalizeBody(messages, request, spec) {
  const body = { model: spec.model, messages, stream: true, stream_options: { include_usage: true } };
  if (spec.temperature !== undefined) body.temperature = spec.temperature;
  if (spec.maxTokens !== undefined) body.max_tokens = spec.maxTokens;
  // R/src/upstream.ts:4573: omit unsupported "off" values rather than renaming model ids.
  if (spec.thinking && spec.reasoningEffort) body.reasoning_effort = spec.reasoningEffort;
  const tools = requestTools(request);
  if (tools?.length) body.tools = tools.map((tool) => ({ type: 'function', function: tool }));
  for (const key of ['top_p', 'presence_penalty', 'frequency_penalty', 'parallel_tool_calls']) {
    if (request[key] !== undefined) body[key] = request[key];
  }
  if (request.tool_choice != null) {
    const choice = request.tool_choice;
    if (typeof choice === 'string') body.tool_choice = choice;
    else if (choice.type === 'function') body.tool_choice = { type: 'function', function: { name: choice.name } };
    else throw new WorkBuddyError('configuration');
  }
  if (request.text?.format) {
    const format = request.text.format;
    body.response_format = format.type === 'json_schema'
      ? { type: 'json_schema', json_schema: { name: format.name, schema: format.schema, description: format.description, strict: format.strict } }
      : format;
  }
  // PLAN-v3 §3.3 explicitly retains upstream prompt/schema rewrites; fixtures lock their effect.
  return prepareChatBody(JSON.stringify(body));
}

export function buildBody(request, spec, options = {}, keepThinking = true) {
  const messages = nativeChatInput(request, options).map((message) => {
    if (message.parts?.some((part) => part.type !== 'text') || message.blobs?.length) {
      throw new WorkBuddyError('configuration');
    }
    return finalizeMessage(message, message.content, spec, keepThinking);
  });
  return finalizeBody(messages, request, spec);
}

export async function buildBodyAsync(request, spec, options = {}, keepThinking = true, { readBlob } = {}) {
  const rawMessages = nativeChatInput(request, options);
  const messages = [];
  for (const message of rawMessages) {
    if (message.parts?.some((part) => part.type !== 'text' && part.type !== 'image_url')) {
      throw new WorkBuddyError('configuration');
    }
    const imageParts = [];
    for (const blob of message.blobs ?? []) {
      const mime = typeof blob?.mime === 'string' ? blob.mime : '';
      if (!mime.startsWith('image/') && !mime.startsWith('text/')) {
        throw new WorkBuddyError('configuration');
      }
      if (!mime.startsWith('image/') || !readBlob) continue;
      const bytes = await readBlob(blob.handle);
      if (!bytes) continue;
      const base64 = (Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)).toString('base64');
      imageParts.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${base64}` } });
    }
    const content = message.parts || imageParts.length
      ? [...(message.parts ? message.parts.map((part) => ({ ...part })) : [{ type: 'text', text: message.content ?? '' }]), ...imageParts]
      : message.content;
    messages.push(finalizeMessage(message, content, spec, keepThinking));
  }
  return finalizeBody(messages, request, spec);
}
