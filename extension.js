'use strict';

/**
 * Tongji (同济大学人工智能服务平台) language model provider for Copilot Chat.
 *
 * Registers the `tongji` vendor through the `vscode.lm.registerLanguageModelChatProvider`
 * API so that the platform's models show up as a "Tongji" model group in the picker.
 */

const vscode = require('vscode');
const https = require('https');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

const VENDOR = 'tongji';
const SECTION = 'tongji';
const SECRET_KEY = 'tongji.apiKey';
const MODEL_CACHE_KEY = 'tongji.modelCache';
const KEY_FILE = path.join(os.homedir(), '.tongji-copilot', 'api-key');
const IDLE_TIMEOUT_MS = 180000;

/**
 * Fallback catalogue, used when `/v1/models` is unreachable (off campus, no key, ...).
 * Context lengths, capabilities and thinking levels come from the platform's model hub.
 */
const KNOWN_MODELS = [
  { id: 'DeepSeek-V4.1-Flash', name: 'DeepSeek V4.1 Flash', context: 1048576, vision: true, tools: true, thinking: true, levels: ['none', 'low', 'high', 'xhigh', 'max'], defaultLevel: 'high' },
  { id: 'MiniMax-M3.1-Flash', name: 'MiniMax M3.1 Flash', context: 524288, vision: true, tools: true, thinking: true, levels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultLevel: 'high' },
  { id: 'GLM-5.3', name: 'GLM 5.3', context: 524288, vision: false, tools: true, thinking: true, levels: ['low', 'high', 'max'], defaultLevel: 'high' },
  { id: 'GLM-5.3-Flash', name: 'GLM 5.3 Flash', context: 1048576, vision: true, tools: true, thinking: true, levels: ['low', 'high', 'max'], defaultLevel: 'high' },
  { id: 'MiMo-V2.6-Pro', name: 'MiMo V2.6 Pro', context: 524288, vision: true, tools: true, thinking: true, levels: ['none', 'high'], defaultLevel: 'high' },
  { id: 'MiMo-V2.6-Flash', name: 'MiMo V2.6 Flash', context: 1048576, vision: true, tools: true, thinking: true, levels: ['none', 'high'], defaultLevel: 'high' },
  { id: 'Qwen3.8-Flash-Next', name: 'Qwen3.8 Flash Next', context: 1048576, vision: true, tools: true, thinking: true, levels: ['none', 'low', 'medium', 'xhigh'], defaultLevel: 'medium' },
  { id: 'Qwen3.8-27B', name: 'Qwen3.8 27B', context: 262144, vision: true, tools: true, thinking: true, levels: ['none', 'low', 'medium', 'xhigh'], defaultLevel: 'medium' },
  { id: 'Qwen3.8-Max', name: 'Qwen3.8 Max', context: 262144, vision: false, tools: true, thinking: true, levels: ['low', 'medium', 'xhigh'], defaultLevel: 'medium' },
  { id: 'Kimi-K3', name: 'Kimi K3', context: 131072, vision: true, tools: true, thinking: true, levels: ['low', 'high', 'max'], defaultLevel: 'high' },
];

const LEVEL_LABELS = {
  none: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高',
};

const LEVEL_DESCRIPTIONS = {
  none: '不生成思考过程，响应最快、消耗最少',
  minimal: '最低思考强度',
  low: '较低思考强度',
  medium: '中等思考强度',
  high: '较高思考强度',
  xhigh: '高思考强度',
  max: '最高思考强度',
};

const NON_CHAT_PATTERN = /embedding|rerank|reranker|tts|asr|whisper|sensevoice|cosyvoice|paraformer|ocr|speech/i;

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

let logChannel;

function extensionVersion() {
  try {
    return require(path.join(__dirname, 'package.json')).version;
  } catch {
    return 'unknown';
  }
}

function log(message, error) {
  const line = `[${new Date().toISOString()}] ${message}`;
  if (error) {
    logChannel?.appendLine(`${line} :: ${error?.stack || error}`);
  } else {
    logChannel?.appendLine(line);
  }
}

// ---------------------------------------------------------------------------
// Configuration helpers
// ---------------------------------------------------------------------------

function cfg() {
  return vscode.workspace.getConfiguration(SECTION);
}

function getBaseUrl() {
  const raw = (cfg().get('baseUrl') || 'https://agi.tongji.edu.cn/v1').trim();
  return raw.replace(/\/+$/, '');
}

function getInternalAddress() {
  const raw = cfg().get('internalAddress');
  // `undefined` means "not configured" (fall back to the built-in default), `''` means "use DNS".
  const value = raw === undefined ? '10.67.0.251' : String(raw);
  return value.trim();
}

function getMaxOutputTokens() {
  const value = Number(cfg().get('maxOutputTokens'));
  return Number.isFinite(value) && value > 0 ? value : 32768;
}

function readKeyFile() {
  try {
    const value = fs.readFileSync(KEY_FILE, 'utf8').trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

function splitUrl(baseUrl) {
  const url = new URL(baseUrl);
  return { url, origin: `${url.protocol}//${url.host}`, pathname: url.pathname.replace(/\/+$/, '') };
}

/** Try the configured internal address first, then the normal DNS resolution. */
function buildCandidates() {
  const internal = getInternalAddress();
  if (internal && net.isIP(internal)) {
    return [internal, undefined];
  }
  return [undefined];
}

function makeLookup(address) {
  return (hostname, options, callback) => {
    const family = net.isIP(address);
    if (options && options.all) {
      return callback(null, [{ address, family }]);
    }
    return callback(null, address, family);
  };
}

function openRequest(url, { method = 'GET', headers, body, address }) {
  const isHttps = url.protocol === 'https:';
  const transport = isHttps ? https : http;
  const options = {
    protocol: url.protocol,
    host: url.hostname,
    port: url.port || (isHttps ? 443 : 80),
    path: url.pathname + url.search,
    method,
    headers,
    autoSelectFamily: false,
  };
  if (isHttps) {
    options.servername = url.hostname;
  }
  if (address) {
    options.lookup = makeLookup(address);
  }
  return new Promise((resolve, reject) => {
    const request = transport.request(options, (response) => resolve({ request, response }));
    request.on('error', reject);
    if (body) {
      request.write(body);
    }
    request.end();
  });
}

function readAll(stream) {
  return new Promise((resolve, reject) => {
    let text = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => (text += chunk));
    stream.on('end', () => resolve(text));
    stream.on('error', reject);
  });
}

class HttpError extends Error {
  constructor(status, body, url) {
    super(describeHttpError(status, body, url));
    this.status = status;
    this.body = body;
    this.retryable = status === 403 && /网络环境|network environment/i.test(body || '');
  }
}

class NetworkError extends Error {}

function describeHttpError(status, body, url) {
  let detail = '';
  try {
    const parsed = JSON.parse(body);
    const error = parsed.error;
    if (typeof error === 'string') {
      detail = error;
    } else if (error && typeof error.message === 'string') {
      detail = error.message;
    } else if (typeof parsed.message === 'string') {
      detail = parsed.message;
    }
  } catch {
    detail = (body || '').slice(0, 400).trim();
  }
  const suffix = detail ? `：${detail}` : '';
  switch (status) {
    case 400:
      return `请求格式有误 (HTTP 400)${suffix}`;
    case 401:
      return `API Key 无效、已停用或已删除 (HTTP 401)${suffix}`;
    case 403:
      return /网络环境/.test(detail)
        ? `当前网络环境不被平台允许，请连接校园网 / 学校 VPN，或在设置中填写 tongji.internalAddress (HTTP 403)${suffix}`
        : `鉴权失败 (HTTP 403)${suffix}`;
    case 404:
      return `模型不存在或不在当前套餐内 (HTTP 404)${suffix}`;
    case 429:
      return `额度已用完或并发超限 (HTTP 429)${suffix}`;
    default:
      return `请求失败 (HTTP ${status})${suffix || ` ${url}`}`;
  }
}

function isRetryableNetworkError(error) {
  return (
    error instanceof NetworkError ||
    ['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'ECONNRESET', 'EAI_AGAIN'].includes(error?.code)
  );
}

/**
 * Run `consumer` against the first reachable endpoint. If the request is rejected because of the
 * network environment (or the socket fails), retry with the normal DNS resolution.
 */
async function withCandidates(url, options, consumer) {
  const candidates = buildCandidates();
  let lastError;
  for (let index = 0; index < candidates.length; index++) {
    const address = candidates[index];
    const hasNext = index < candidates.length - 1;
    let opened;
    try {
      opened = await openRequest(url, { ...options, address });
    } catch (error) {
      lastError = new NetworkError(`无法连接 ${url.host}${error?.code ? ` (${error.code})` : ''}`);
      lastError.code = error?.code;
      if (hasNext && isRetryableNetworkError(error)) {
        log(`connect failed via ${address || 'dns'}: ${error?.code}`, error);
        continue;
      }
      throw lastError;
    }

    const status = opened.response.statusCode || 0;
    if (status >= 400) {
      const body = await readAll(opened.response);
      const error = new HttpError(status, body, url.toString());
      if (error.retryable && hasNext) {
        log(`retry via dns after ${status} from ${address}`);
        lastError = error;
        continue;
      }
      throw error;
    }

    return consumer(opened.response, opened.request);
  }
  throw lastError;
}

// ---------------------------------------------------------------------------
// Message / tool conversion
// ---------------------------------------------------------------------------

const ROLE_USER = 1;
const ROLE_ASSISTANT = 2;
const ROLE_SYSTEM = 3;

function roleName(role) {
  if (role === vscode.LanguageModelChatMessageRole?.Assistant || role === ROLE_ASSISTANT) {
    return 'assistant';
  }
  if (role === vscode.LanguageModelChatMessageRole?.User || role === ROLE_USER) {
    return 'user';
  }
  if (role === ROLE_SYSTEM) {
    return 'system';
  }
  return 'user';
}

function isInstance(value, ctorName) {
  const ctor = vscode[ctorName];
  return typeof ctor === 'function' && value instanceof ctor;
}

const IMAGE_MIME = /^image\/[a-z0-9.+-]+$/i;
const BASE64_BODY = /^[A-Za-z0-9+/=\s]+$/;
const MIN_BASE64_LENGTH = 16;

/**
 * Image payloads reach the extension as JSON text in several shapes, e.g.
 *   {"mimeType":"image/png","data":"iVBOR..."}
 *   {"mimeType":"image/png","size":1234,"data":"iVBOR..."}
 *   {"name":"view","response":{"images":[{"mimeType":"image/png","size":1,"data":"..."}]}}
 * so the patterns allow other keys between `mimeType` and `data`, in either order,
 * while `[^{}]` keeps a match inside a single JSON object.
 */
const IMAGE_JSON_PATTERNS = [
  /\{[^{}]*"mimeType"\s*:\s*"(image\/[a-z0-9.+-]+)"[^{}]*?"data"\s*:\s*"([A-Za-z0-9+/=\s]*)"[^{}]*\}/gi,
  /\{[^{}]*"data"\s*:\s*"([A-Za-z0-9+/=\s]*)"[^{}]*?"mimeType"\s*:\s*"(image\/[a-z0-9.+-]+)"[^{}]*\}/gi,
];
const IMAGE_DATA_URL = /data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/gi;
// The host may cut a long payload before it reaches us; say so instead of leaving
// the model with a wall of half a base64 string it cannot use. Applied after the
// complete patterns above, so only unparsable leftovers match.
const TRUNCATED_IMAGE = /"mimeType"\s*:\s*"(image\/[a-z0-9.+-]+)"[^{}]*?"data"\s*:\s*"([A-Za-z0-9+/=]{200,})/i;
const LEFTOVER_BASE64 = /[A-Za-z0-9+/]{300,}={0,2}/;

function bytesOf(value) {
  if (Buffer.isBuffer(value)) {
    return Buffer.from(value);
  }
  // `ArrayBuffer.isView` also recognises typed arrays from another realm, where
  // `instanceof Uint8Array` silently fails.
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value) && value.every((entry) => typeof entry === 'number')) {
    return Buffer.from(value);
  }
  // A JSON round-trip turns the bytes into {"0":137,"1":80,...}.
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length > 0 && keys.every((key) => /^\d+$/.test(key) && typeof value[key] === 'number')) {
      return Buffer.from(keys.sort((a, b) => Number(a) - Number(b)).map((key) => value[key]));
    }
  }
  return undefined;
}

const IMAGE_SIGNATURES = [
  { mimeType: 'image/png', test: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { mimeType: 'image/jpeg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mimeType: 'image/gif', test: (b) => b.length > 6 && b.slice(0, 4).toString('latin1') === 'GIF8' },
  { mimeType: 'image/bmp', test: (b) => b.length > 2 && b[0] === 0x42 && b[1] === 0x4d },
  {
    mimeType: 'image/webp',
    test: (b) => b.length > 12 && b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP',
  },
];

/** Detect the real format from the bytes; the declared mime type is not trusted. */
function sniffImageType(bytes) {
  const match = IMAGE_SIGNATURES.find((signature) => signature.test(bytes));
  return match?.mimeType;
}

/**
 * A truncated payload still starts with a valid header, and the platform answers
 * 400 "image file is truncated", which fails the whole request. Check the trailer
 * so incomplete images are dropped instead.
 */
function isCompleteImage(bytes, mimeType) {
  const tail = (length) => bytes.slice(Math.max(0, bytes.length - length));
  switch (mimeType) {
    case 'image/png':
      return tail(8).toString('latin1').includes('IEND');
    case 'image/jpeg':
      return bytes.length > 4 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9;
    case 'image/gif':
      return bytes[bytes.length - 1] === 0x3b;
    case 'image/bmp': {
      const declared = bytes.length > 6 ? bytes.readUInt32LE(2) : -1;
      return declared === bytes.length;
    }
    case 'image/webp': {
      const declared = bytes.length > 8 ? bytes.readUInt32LE(4) + 8 : -1;
      return declared === bytes.length;
    }
    default:
      return true;
  }
}

function looksLikeBase64Text(bytes) {
  if (bytes.length < MIN_BASE64_LENGTH) {
    return false;
  }
  const text = bytes.toString('latin1');
  return BASE64_BODY.test(text);
}

/**
 * Turns a candidate payload into real image bytes. The host sometimes hands over
 * base64 *text* wrapped in a byte array (or a second base64 layer), which the
 * platform rejects with "cannot identify image file" and which fails the whole
 * request, so anything that is not a recognisable image is dropped here.
 */
function normalizeImage(mimeType, rawBase64) {
  const base64 = String(rawBase64 || '').replace(/\s+/g, '');
  if (base64.length < MIN_BASE64_LENGTH) {
    return undefined;
  }
  let bytes;
  try {
    bytes = Buffer.from(base64, 'base64');
  } catch {
    return undefined;
  }
  if (bytes.length === 0) {
    return undefined;
  }

  let detected = sniffImageType(bytes);
  if (!detected && looksLikeBase64Text(bytes)) {
    const inner = Buffer.from(bytes.toString('latin1').replace(/\s+/g, ''), 'base64');
    const innerType = sniffImageType(inner);
    if (innerType) {
      detected = innerType;
      bytes = inner;
    }
  }
  if (!detected) {
    return undefined;
  }
  if (!isCompleteImage(bytes, detected)) {
    return undefined;
  }
  return { mimeType: detected, base64: bytes.toString('base64') };
}

function imageFromValue(value) {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const mimeType = typeof value.mimeType === 'string' ? value.mimeType.trim() : '';
  if (!IMAGE_MIME.test(mimeType)) {
    return undefined;
  }
  const data = value.data;
  const bytes = bytesOf(data);
  if (bytes) {
    return normalizeImage(mimeType, bytes.toString('base64'));
  }
  if (typeof data === 'string' && BASE64_BODY.test(data)) {
    return normalizeImage(mimeType, data);
  }
  return undefined;
}

function imageBytes(base64) {
  return Math.floor((base64.length * 3) / 4);
}

function imagePlaceholder(mimeType, base64, model) {
  if (model.vision) {
    return undefined;
  }
  return `[image omitted: ${mimeType}, ${imageBytes(base64)} bytes — the selected model does not accept image input]`;
}

/** Pull base64 images out of text so they can be re-sent as real image content. */
function extractTextImages(text, model) {
  const images = [];
  const replace = (mimeType, rawBase64) => {
    const image = normalizeImage(mimeType, rawBase64);
    if (!image) {
      return `[image omitted: ${mimeType} payload is not a decodable image]`;
    }
    const placeholder = imagePlaceholder(image.mimeType, image.base64, model);
    if (placeholder) {
      return placeholder;
    }
    images.push(image);
    return `[image: ${image.mimeType}, ${imageBytes(image.base64)} bytes]`;
  };

  let cleaned = text;
  for (const pattern of IMAGE_JSON_PATTERNS) {
    cleaned = cleaned.replace(pattern, (match, first, second) =>
      IMAGE_MIME.test(first) ? replace(first, second) : replace(second, first)
    );
  }
  cleaned = cleaned.replace(IMAGE_DATA_URL, (match, mimeType, base64) => replace(mimeType, base64));
  cleaned = cleaned.replace(TRUNCATED_IMAGE, (match, mimeType, base64) =>
    `[image truncated by the host: ${mimeType}, at least ${imageBytes(base64)} bytes — read the file again with view]`
  );
  return { text: cleaned, images };
}

/**
 * Splits a tool result into text and images. Images have to be lifted out of the
 * result: the OpenAI `tool` message schema is text-only, so a data part would
 * otherwise reach the model as a wall of base64 instead of a picture.
 */
function toolResultContent(part, model) {
  const content = part.content ?? part.parts ?? [];
  const raw = typeof content === 'string' ? [content] : content;
  const chunks = [];
  const images = [];
  const kinds = [];
  for (const item of raw) {
    const image = imageFromValue(item);
    if (typeof item === 'string') {
      chunks.push(item);
      kinds.push('string');
    } else if (image) {
      const placeholder = imagePlaceholder(image.mimeType, image.base64, model);
      if (placeholder) {
        chunks.push(placeholder);
      } else {
        images.push(image);
      }
      kinds.push(`image(${image.mimeType})`);
    } else if (item && typeof item === 'object' && typeof item.mimeType === 'string') {
      const label = /^image\//i.test(item.mimeType)
        ? `[image omitted: ${item.mimeType} payload is not a decodable image]`
        : `[binary ${item.mimeType || 'data'} omitted]`;
      chunks.push(label);
      kinds.push(`binary(${item.mimeType})`);
    } else if (typeof item?.value === 'string') {
      chunks.push(item.value);
      kinds.push(item?.constructor?.name ?? 'value');
    } else if (typeof item?.text === 'string') {
      chunks.push(item.text);
      kinds.push(item?.constructor?.name ?? 'text');
    } else if (item !== undefined) {
      kinds.push(item?.constructor?.name ?? typeof item);
      try {
        chunks.push(JSON.stringify(item));
      } catch {
        /* ignore unserialisable content */
      }
    }
  }

  const extracted = extractTextImages(chunks.join('\n'), model);
  images.push(...extracted.images);
  if (extracted.images.length > 0) {
    kinds.push(`image(in text: ${extracted.images.map((image) => image.mimeType).join(', ')})`);
  }
  return { text: extracted.text, images, kinds };
}

function partShape(part) {
  if (typeof part === 'string') {
    return 'string';
  }
  if (!part || typeof part !== 'object') {
    return typeof part;
  }
  const name = part.constructor?.name;
  const mimeType = typeof part.mimeType === 'string' ? part.mimeType : undefined;
  if (name && name !== 'Object') {
    return mimeType ? `${name}(${mimeType})` : name;
  }
  return mimeType ? `{${mimeType}}` : 'object';
}

function convertMessages(messages, model) {
  const result = [];
  const toolKinds = [];
  const messageShapes = [];
  for (const message of messages) {
    const role = roleName(message.role);
    let text = '';
    let reasoning = '';
    const images = [];
    const toolCalls = [];
    const toolResults = [];
    const shapes = [];

    for (const part of message.content ?? []) {
      shapes.push(partShape(part));
      if (isInstance(part, 'LanguageModelTextPart')) {
        text += part.value;
      } else if (isInstance(part, 'LanguageModelToolCallPart')) {
        toolCalls.push({
          id: part.callId,
          type: 'function',
          function: { name: part.name, arguments: JSON.stringify(part.input ?? {}) },
        });
      } else if (isInstance(part, 'LanguageModelToolResultPart')) {
        const converted = toolResultContent(part, model);
        toolResults.push({ callId: part.callId, text: converted.text, images: converted.images });
        toolKinds.push(...converted.kinds);
      } else if (isInstance(part, 'LanguageModelThinkingPart')) {
        const value = part.value;
        reasoning += Array.isArray(value) ? value.join('') : String(value ?? '');
      } else {
        const image = imageFromValue(part);
        if (image) {
          const placeholder = imagePlaceholder(image.mimeType, image.base64, model);
          if (placeholder) {
            text += placeholder;
          } else {
            images.push(`data:${image.mimeType};base64,${image.base64}`);
          }
        }
      }
    }

    // Base64 images also arrive as plain message text (Copilot serialises tool
    // results that way in some paths), so every text is scanned, not just tool results.
    const fromText = extractTextImages(text, model);
    text = fromText.text;
    if (role !== 'assistant') {
      for (const image of fromText.images) {
        images.push(`data:${image.mimeType};base64,${image.base64}`);
      }
    }
    if (fromText.images.length > 0) {
      toolKinds.push(`image(in ${role} text: ${fromText.images.map((image) => image.mimeType).join(', ')})`);
    }
    const leftover = LEFTOVER_BASE64.exec(text);
    if (leftover) {
      log(`unrecognised base64 blob (${leftover[0].length} chars, starts "${leftover[0].slice(0, 48)}…")`);
    }
    if (shapes.length > 0) {
      messageShapes.push(`${role}[${shapes.join(',')}]`);
    }

    if (role === 'assistant') {
      if (text || toolCalls.length > 0) {
        const converted = { role: 'assistant', content: text || '' };
        if (toolCalls.length > 0) {
          converted.tool_calls = toolCalls;
        }
        if (reasoning) {
          converted.reasoning_content = reasoning;
        }
        result.push(converted);
      }
    } else if (role === 'system') {
      if (text) {
        result.push({ role: 'system', content: text });
      }
    } else if (images.length > 0) {
      result.push({
        role: 'user',
        content: [
          ...(text ? [{ type: 'text', text }] : []),
          ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
        ],
      });
    } else if (text) {
      result.push({ role: 'user', content: text });
    }

    const toolImages = [];
    for (const toolResult of toolResults) {
      result.push({ role: 'tool', tool_call_id: toolResult.callId, content: toolResult.text || '(empty)' });
      for (const image of toolResult.images) {
        toolImages.push({
          callId: toolResult.callId,
          url: `data:${image.mimeType};base64,${image.base64}`,
        });
      }
    }
    // Tool messages cannot carry images, so re-attach them as a follow-up user message.
    if (toolImages.length > 0) {
      const callIds = [...new Set(toolImages.map((image) => image.callId))];
      result.push({
        role: 'user',
        content: [
          { type: 'text', text: `Image(s) returned by tool call ${callIds.join(', ')}:` },
          ...toolImages.map((image) => ({ type: 'image_url', image_url: { url: image.url } })),
        ],
      });
    }
  }

  const shown = messageShapes.slice(0, 60).join(' ');
  log(`incoming (${messageShapes.length}): ${shown}${messageShapes.length > 60 ? ' …' : ''}`);
  if (toolKinds.length > 0) {
    const imageMessages = result.filter((message) => Array.isArray(message.content)).length;
    log(`image sources: ${toolKinds.join(' | ')} | image messages: ${imageMessages}`);
  }
  return result;
}

function convertTools(tools, model) {
  if (!model.tools || !tools || tools.length === 0) {
    return undefined;
  }
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.inputSchema ?? { type: 'object', properties: {} },
    },
  }));
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

class TongjiProvider {
  constructor(context) {
    this.context = context;
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeLanguageModelChatInformation = this._emitter.event;
    this._models = undefined;
    this._modelsFetchedAt = 0;
  }

  refreshModels() {
    this._models = undefined;
    this._modelsFetchedAt = 0;
    this._emitter.fire();
  }

  async getApiKey() {
    const stored = await this.context.secrets.get(SECRET_KEY);
    if (stored && stored.trim()) {
      return stored.trim();
    }
    const fromSettings = (cfg().get('apiKey') || '').trim();
    if (fromSettings) {
      return fromSettings;
    }
    const fromFile = readKeyFile();
    if (fromFile) {
      return fromFile;
    }
    const fromEnv = (process.env.TONGJI_API_KEY || '').trim();
    return fromEnv || undefined;
  }

  async promptForApiKey() {
    const value = await vscode.window.showInputBox({
      title: 'Tongji API Key',
      prompt: '在 agi.tongji.edu.cn → 我的 API Key 中创建，形如 sk-xxxxxxxx',
      password: true,
      ignoreFocusOut: true,
      validateInput: (input) => (input && input.trim() ? undefined : 'API Key 不能为空'),
    });
    if (!value) {
      return false;
    }
    await this.context.secrets.store(SECRET_KEY, value.trim());
    log('api key stored');
    this.refreshModels();
    vscode.window.showInformationMessage('Tongji API Key 已保存。');
    return true;
  }

  /** Merge the live `/v1/models` list with the built-in catalogue. */
  async listModels() {
    const baseUrl = getBaseUrl();
    const now = Date.now();
    if (this._models && now - this._modelsFetchedAt < 10 * 60 * 1000) {
      return this._models;
    }

    let discovered;
    try {
      const apiKey = await this.getApiKey();
      if (apiKey) {
        const { url, pathname } = splitUrl(baseUrl);
        url.pathname = `${pathname}/models`;
        url.search = '';
        const text = await withCandidates(url, { headers: authHeaders(apiKey) }, readAll);
        const parsed = JSON.parse(text);
        const list = parsed.data ?? parsed.models ?? [];
        discovered = list.map((entry) => (typeof entry === 'string' ? entry : entry.id)).filter(Boolean);
      }
    } catch (error) {
      log('model discovery failed, using built-in catalogue', error);
    }

    const merged = mergeModels(discovered);
    this._models = merged;
    this._modelsFetchedAt = now;
    try {
      await this.context.globalState.update(MODEL_CACHE_KEY, { models: merged.map((m) => m.id), at: now });
    } catch {
      /* ignore cache write failures */
    }
    return merged;
  }

  async provideLanguageModelChatInformation() {
    const models = await this.listModels();
    const apiKey = await this.getApiKey();
    return models.map((model) => toChatInfo(model, Boolean(apiKey)));
  }

  async provideLanguageModelChatResponse(modelInfo, messages, options, progress, token) {
    const apiKey = await this.getApiKey();
    if (!apiKey) {
      throw new Error('尚未配置 Tongji API Key：请运行命令 “Tongji: 设置 API Key”。');
    }

    const model = (await this.listModels()).find((entry) => entry.id === modelInfo.id) ?? {
      id: modelInfo.id,
      name: modelInfo.name,
      context: 131072,
      vision: Boolean(modelInfo.capabilities?.imageInput),
      tools: Boolean(modelInfo.capabilities?.toolCalling),
      thinking: false,
    };

    const { url, pathname } = splitUrl(getBaseUrl());
    url.pathname = `${pathname}/chat/completions`;
    url.search = '';

    const body = {
      model: model.id,
      messages: convertMessages(messages, model),
      stream: true,
      max_tokens: options?.modelOptions?.maxTokens ?? modelInfo.maxOutputTokens ?? getMaxOutputTokens(),
    };
    const reasoningEffort = resolveReasoningEffort(model, options);
    if (reasoningEffort) {
      body.reasoning_effort = reasoningEffort;
    }
    const tools = convertTools(options?.tools, model);
    if (tools) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }

    log(
      `chat ${model.id} -> ${url.origin}${url.pathname} (tools=${tools ? tools.length : 0}, effort=${reasoningEffort ?? '-'})`
    );

    await withCandidates(url, { method: 'POST', headers: authHeaders(apiKey), body: JSON.stringify(body) }, (response, request) =>
      consumeStream({ response, request, progress, token })
    );
  }

  async provideTokenCount(modelInfo, text) {
    let value = '';
    let images = 0;
    if (typeof text === 'string') {
      value = text;
    } else {
      for (const part of text?.content ?? []) {
        if (isInstance(part, 'LanguageModelTextPart')) {
          value += part.value;
        } else if (isInstance(part, 'LanguageModelToolResultPart')) {
          const converted = toolResultContent(part, { vision: true });
          value += converted.text;
          images += converted.images.length;
        } else if (imageFromValue(part)) {
          images += 1;
        }
      }
    }
    const extracted = extractTextImages(value, { vision: true });
    images += extracted.images.length;
    // Base64 is stripped above; bill each image as a flat estimate instead.
    return Math.max(1, Math.ceil(extracted.text.length / 3.5) + images * 800);
  }
}

function authHeaders(apiKey) {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
    Accept: 'text/event-stream',
  };
}

function mergeModels(discovered) {
  const byId = new Map(KNOWN_MODELS.map((model) => [model.id.toLowerCase(), model]));
  const ids = discovered && discovered.length > 0 ? discovered : KNOWN_MODELS.map((model) => model.id);
  const result = [];
  for (const id of ids) {
    if (NON_CHAT_PATTERN.test(id)) {
      continue;
    }
    const known = byId.get(id.toLowerCase());
    result.push(
      known ?? {
        id,
        name: id,
        context: 131072,
        vision: true,
        tools: true,
        thinking: false,
      }
    );
  }
  // Keep the familiar order: known models first, then anything new from the platform.
  const order = new Map(KNOWN_MODELS.map((model, index) => [model.id, index]));
  result.sort((a, b) => (order.get(a.id) ?? 999) - (order.get(b.id) ?? 999));
  return result;
}

function toChatInfo(model, hasApiKey) {
  const maxOutputTokens = Math.min(getMaxOutputTokens(), Math.max(8192, Math.floor(model.context / 8)));
  const capabilityText = `${formatContext(model.context)} 上下文${model.thinking ? ' · 深度思考' : ''}${
    model.vision ? ' · 图像理解' : ''
  }${model.tools ? ' · 工具调用' : ''}`;
  const configurationSchema = model.levels?.length ? buildThinkingSchema(model) : undefined;
  return {
    id: model.id,
    name: model.name,
    family: 'tongji',
    version: '1',
    detail: hasApiKey ? capabilityText : '尚未配置 Tongji API Key（运行 “Tongji: 设置 API Key”）',
    tooltip: `同济大学人工智能服务平台 · ${model.id}`,
    statusIcon: hasApiKey ? undefined : new vscode.ThemeIcon('warning'),
    maxInputTokens: Math.max(1024, model.context - maxOutputTokens),
    maxOutputTokens,
    isBYOK: true,
    isUserSelectable: true,
    capabilities: {
      toolCalling: model.tools,
      imageInput: model.vision,
    },
    ...(configurationSchema ? { configurationSchema } : {}),
  };
}

/** Per-model "思考深度" picker (mapped to the platform's `reasoning_effort`). */
function buildThinkingSchema(model) {
  return {
    properties: {
      reasoningEffort: {
        type: 'string',
        title: '思考深度',
        enum: model.levels,
        enumItemLabels: model.levels.map((level) => LEVEL_LABELS[level] ?? level),
        enumDescriptions: model.levels.map((level) => LEVEL_DESCRIPTIONS[level] ?? ''),
        default: model.defaultLevel ?? model.levels[0],
        group: 'navigation',
      },
    },
  };
}

function resolveReasoningEffort(model, options) {
  if (!model.levels?.length) {
    return undefined;
  }
  const requested =
    options?.modelOptions?.reasoningEffort ??
    options?.modelConfiguration?.reasoningEffort ??
    options?.configuration?.reasoningEffort;
  return model.levels.includes(requested) ? requested : (model.defaultLevel ?? model.levels[0]);
}

function formatContext(tokens) {
  if (tokens >= 1048576) {
    return '1M';
  }
  return `${Math.round(tokens / 1024)}K`;
}

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

async function consumeStream({ response, request, progress, token }) {
  response.setEncoding('utf8');

  let buffer = '';
  let textReported = false;
  let finished = false;
  let latestUsage;
  const toolCallBuffer = new Map();

  const cancelListener = token.onCancellationRequested(() => {
    try {
      request.destroy();
    } catch {
      /* ignore */
    }
  });

  const idleTimer = () => {
    let handle;
    const arm = () => {
      clearTimeout(handle);
      handle = setTimeout(() => {
        try {
          request.destroy(new Error('Tongji 服务响应超时'));
        } catch {
          /* ignore */
        }
      }, IDLE_TIMEOUT_MS);
    };
    arm();
    return { arm, dispose: () => clearTimeout(handle) };
  };
  const watchdog = idleTimer();

  const reportText = (value) => {
    if (!value) {
      return;
    }
    textReported = true;
    progress.report(new vscode.LanguageModelTextPart(value));
  };
  const reportThinking = (value) => {
    if (value && typeof vscode.LanguageModelThinkingPart === 'function') {
      progress.report(new vscode.LanguageModelThinkingPart(value));
    }
  };

  const flushToolCalls = () => {
    if (finished || toolCallBuffer.size === 0) {
      return;
    }
    finished = true;
    for (const call of toolCallBuffer.values()) {
      let input = {};
      try {
        input = call.arguments ? JSON.parse(call.arguments) : {};
      } catch {
        input = { raw: call.arguments };
      }
      progress.report(
        new vscode.LanguageModelToolCallPart(call.id || `call_${call.index}`, call.name || 'unknown', input)
      );
    }
  };

  try {
    await new Promise((resolve, reject) => {
      response.on('data', (chunk) => {
        watchdog.arm();
        buffer += chunk;
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
          if (!line || line.startsWith(':') || !line.startsWith('data:')) {
            continue;
          }
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') {
            continue;
          }
          let event;
          try {
            event = JSON.parse(payload);
          } catch {
            continue;
          }
          if (event.error) {
            reject(new Error(event.error.message || '模型返回错误'));
            return;
          }
          if (event.usage) {
            latestUsage = event.usage;
          }
          const choice = event.choices?.[0];
          if (!choice) {
            continue;
          }
          const delta = choice.delta ?? choice.message ?? {};
          reportText(delta.content);
          reportThinking(delta.reasoning_content ?? delta.reasoning);
          for (const [position, toolCall] of (delta.tool_calls ?? []).entries()) {
            const index = toolCall.index ?? position;
            const current = toolCallBuffer.get(index) ?? { index, id: '', name: '', arguments: '' };
            if (toolCall.id) {
              current.id = toolCall.id;
            }
            if (toolCall.function?.name) {
              current.name += toolCall.function.name;
            }
            if (toolCall.function?.arguments) {
              current.arguments += toolCall.function.arguments;
            }
            toolCallBuffer.set(index, current);
          }
          if (choice.finish_reason) {
            flushToolCalls();
          }
        }
      });
      response.on('end', resolve);
      response.on('error', reject);
    });
  } catch (error) {
    if (token.isCancellationRequested) {
      return;
    }
    throw new Error(`Tongji 请求失败：${error?.message || error}`);
  } finally {
    watchdog.dispose();
    cancelListener.dispose();
  }

  flushToolCalls();

  if (latestUsage) {
    reportUsage(progress, latestUsage);
  }

  if (!textReported && toolCallBuffer.size === 0) {
    log('stream ended without content');
  }
}

function reportUsage(progress, usage) {
  if (typeof vscode.LanguageModelDataPart !== 'function') {
    return;
  }
  try {
    const payload = {
      prompt_tokens: usage.prompt_tokens ?? 0,
      completion_tokens: usage.completion_tokens ?? 0,
      total_tokens: usage.total_tokens ?? 0,
      prompt_tokens_details: {
        cached_tokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
      },
    };
    progress.report(
      new vscode.LanguageModelDataPart(new TextEncoder().encode(JSON.stringify(payload)), 'usage')
    );
  } catch {
    /* usage reporting is best effort */
  }
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

function activate(context) {
  logChannel = vscode.window.createOutputChannel('Tongji');
  context.subscriptions.push(logChannel);

  const provider = new TongjiProvider(context);

  context.subscriptions.push(
    vscode.commands.registerCommand('tongji.setApiKey', () => provider.promptForApiKey()),
    vscode.commands.registerCommand('tongji.clearApiKey', async () => {
      await context.secrets.delete(SECRET_KEY);
      provider.refreshModels();
      vscode.window.showInformationMessage('Tongji API Key 已清除。');
    }),
    vscode.commands.registerCommand('tongji.refreshModels', async () => {
      provider.refreshModels();
      const models = await provider.listModels();
      vscode.window.showInformationMessage(`Tongji: 已刷新，共 ${models.length} 个对话模型。`);
    }),
    vscode.commands.registerCommand('tongji.showLog', () => logChannel.show()),
    vscode.lm.registerLanguageModelChatProvider(VENDOR, provider),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(SECTION)) {
        provider.refreshModels();
      }
    })
  );

  log(
    `activated v${extensionVersion()} (baseUrl=${getBaseUrl()}, internal=${getInternalAddress() || 'dns'})`
  );

  // Make the models discoverable even when Copilot Chat is still starting up.
  Promise.resolve(vscode.extensions?.getExtension('github.copilot-chat')?.activate())
    .catch(() => undefined)
    .then(() => provider.refreshModels());
}

function deactivate() {
  /* nothing to clean up */
}

module.exports = { activate, deactivate };
