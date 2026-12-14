'use strict';

/**
 * Regression tests for the message conversion, focused on images returned by tools
 * (Copilot's `view` tool). Run with `npm test`.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const EXT = path.join(__dirname, '..', 'extension.js');

class LanguageModelTextPart {
  constructor(value) {
    this.value = value;
  }
}
class LanguageModelToolCallPart {
  constructor(callId, name, input) {
    this.callId = callId;
    this.name = name;
    this.input = input;
  }
}
class LanguageModelToolResultPart {
  constructor(callId, content) {
    this.callId = callId;
    this.content = content;
  }
}
class LanguageModelDataPart {
  constructor(data, mimeType) {
    this.data = data;
    this.mimeType = mimeType;
  }
}
class LanguageModelThinkingPart {
  constructor(value) {
    this.value = value;
  }
}
class EventEmitterShim {
  constructor() {
    this.event = () => ({ dispose() {} });
  }
  fire() {}
  dispose() {}
}

function loadExtension() {
  const logs = [];
  const vscode = {
    EventEmitter: EventEmitterShim,
    LanguageModelTextPart,
    LanguageModelToolCallPart,
    LanguageModelToolResultPart,
    LanguageModelDataPart,
    LanguageModelThinkingPart,
    LanguageModelChatMessageRole: { User: 1, Assistant: 2 },
    ThemeIcon: class {},
    window: {
      createOutputChannel: () => ({ appendLine: (line) => logs.push(line), show() {} }),
      showInformationMessage() {},
    },
    workspace: {
      getConfiguration: () => ({ get: () => undefined, update: async () => {} }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
    },
    commands: { registerCommand: () => ({ dispose() {} }) },
    lm: { registerLanguageModelChatProvider: () => ({ dispose() {} }) },
    extensions: { getExtension: () => undefined },
    Uri: { file: (p) => ({ fsPath: p }) },
  };

  const sandbox = {
    require: (name) => (name === 'vscode' ? vscode : require(name)),
    module: { exports: {} },
    exports: {},
    console,
    process,
    Buffer,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(EXT, 'utf8'), sandbox, { filename: EXT });
  sandbox.activate({
    subscriptions: [],
    globalState: { get: () => undefined, update: async () => {} },
    secrets: { get: async () => undefined },
  });
  return { sandbox, logs };
}

const { sandbox, logs } = loadExtension();
const { convertMessages } = sandbox;

// A real 1x1 PNG: the converter validates the IEND trailer, so fake bytes are rejected.
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_BYTES = new Uint8Array(Buffer.from(PNG_B64, 'base64'));
const VISION = { vision: true };
const TEXT_ONLY = { vision: false };

const toolMessage = (content) => ({
  role: 1,
  content: [new LanguageModelToolResultPart('call_1', content)],
});
const imageUrls = (messages) =>
  messages.flatMap((message) =>
    Array.isArray(message.content) ? message.content.filter((part) => part.type === 'image_url') : []
  );

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

test('image data part becomes an image_url after the tool message', () => {
  const result = convertMessages(
    [toolMessage([new LanguageModelTextPart('Viewed image file successfully'), new LanguageModelDataPart(PNG_BYTES, 'image/png')])],
    VISION
  );
  const urls = imageUrls(result);
  assert.strictEqual(result[0].role, 'tool');
  assert.strictEqual(urls.length, 1);
  assert.strictEqual(urls[0].image_url.url, `data:image/png;base64,${PNG_B64}`);
  assert.ok(!result[0].content.includes(PNG_B64), 'tool text must not carry base64');
});

test('plain {mimeType,data} object is recognised without instanceof', () => {
  const result = convertMessages([toolMessage([{ mimeType: 'image/jpeg', data: PNG_BYTES }])], VISION);
  // The declared type is not trusted: the bytes are a PNG.
  assert.ok(imageUrls(result)[0].image_url.url.startsWith('data:image/png;base64,'));
});

test('double-encoded payload is unwrapped once', () => {
  // Bytes that are the ASCII text of a base64 PNG, i.e. one encoding too many.
  const inner = Buffer.from(PNG_B64, 'latin1');
  const result = convertMessages([toolMessage([{ mimeType: 'image/png', data: inner }])], VISION);
  assert.strictEqual(imageUrls(result)[0].image_url.url, `data:image/png;base64,${PNG_B64}`);
});

test('payload that is not an image is never sent', () => {
  const notAnImage = Buffer.from('this is definitely not a png file at all', 'utf8');
  const result = convertMessages([toolMessage([{ mimeType: 'image/png', data: notAnImage }])], VISION);
  assert.strictEqual(imageUrls(result).length, 0);
  assert.match(result[0].content, /not a decodable image/);
});

test('truncated image is dropped instead of failing the request', () => {
  const truncated = Buffer.from(PNG_B64.slice(0, Math.floor(PNG_B64.length / 2)), 'base64');
  const result = convertMessages([toolMessage([{ mimeType: 'image/png', data: truncated }])], VISION);
  assert.strictEqual(imageUrls(result).length, 0);
  assert.match(result[0].content, /not a decodable image/);
});

test('bytes that survived a JSON round-trip are recognised', () => {
  const roundTripped = Object.fromEntries([...PNG_BYTES].map((byte, index) => [String(index), byte]));
  const result = convertMessages([toolMessage([{ mimeType: 'image/png', data: roundTripped }])], VISION);
  assert.strictEqual(imageUrls(result)[0].image_url.url, `data:image/png;base64,${PNG_B64}`);
});

test('base64 json inside a text part is lifted into an image', () => {
  const text = `Viewed image file successfully\n{"mimeType":"image/png","data":"${PNG_B64}"}`;
  const result = convertMessages([toolMessage([new LanguageModelTextPart(text)])], VISION);
  const urls = imageUrls(result);
  assert.strictEqual(urls.length, 1);
  assert.ok(!result[0].content.includes(PNG_B64), 'base64 must be removed from the tool text');
  assert.match(result[0].content, /\[image: image\/png, \d+ bytes\]/);
  assert.ok(Buffer.from(urls[0].image_url.url.split(',')[1], 'base64').equals(Buffer.from(PNG_BYTES)));
});

test('reversed json key order is handled', () => {
  const result = convertMessages([toolMessage([new LanguageModelTextPart(`{"data":"${PNG_B64}","mimeType":"image/png"}`)])], VISION);
  assert.strictEqual(imageUrls(result).length, 1);
});

test('data url inside text is lifted into an image', () => {
  const result = convertMessages([toolMessage([new LanguageModelTextPart(`![shot](data:image/webp;base64,${PNG_B64})`)])], VISION);
  // Declared webp, actual bytes are PNG.
  assert.ok(imageUrls(result)[0].image_url.url.startsWith('data:image/png;base64,'));
});

test('text-only models never receive image content', () => {
  const payloads = [
    [new LanguageModelDataPart(PNG_BYTES, 'image/png')],
    [new LanguageModelTextPart(`{"mimeType":"image/png","data":"${PNG_B64}"}`)],
  ];
  for (const payload of payloads) {
    const result = convertMessages([toolMessage(payload)], TEXT_ONLY);
    assert.strictEqual(imageUrls(result).length, 0);
    assert.ok(JSON.stringify(result).includes('image omitted'));
  }
});

test('plain text tool results stay a single tool message', () => {
  const result = convertMessages([toolMessage([new LanguageModelTextPart('plain output')])], VISION);
  assert.strictEqual(result.length, 1);
  assert.strictEqual(result[0].content, 'plain output');
});

test('non-image binary tool results are summarised', () => {
  const result = convertMessages([toolMessage([new LanguageModelDataPart(new Uint8Array([1, 2, 3]), 'application/octet-stream')])], VISION);
  assert.match(result[0].content, /\[binary application\/octet-stream omitted/);
});

test('images pasted into the chat stay inline', () => {
  const result = convertMessages(
    [{ role: 1, content: [new LanguageModelTextPart('what is this?'), new LanguageModelDataPart(PNG_BYTES, 'image/png')] }],
    VISION
  );
  assert.strictEqual(result.length, 1);
  assert.strictEqual(result[0].content[1].type, 'image_url');
});

test('copilot shape with a size key between mimeType and data', () => {
  const text = `{"mimeType":"image/png","size":${PNG_BYTES.length},"data":"${PNG_B64}"}`;
  const result = convertMessages([toolMessage([new LanguageModelTextPart(text)])], VISION);
  assert.strictEqual(imageUrls(result).length, 1);
});

test('nested {name,response:{images:[...]}} shape', () => {
  const text = JSON.stringify({
    name: 'view',
    response: { images: [{ mimeType: 'image/png', size: PNG_BYTES.length, data: PNG_B64 }] },
  });
  const result = convertMessages([toolMessage([new LanguageModelTextPart(text)])], VISION);
  assert.strictEqual(imageUrls(result).length, 1);
  assert.ok(!result[0].content.includes(PNG_B64));
});

test('base64 json in a user message is lifted into that message', () => {
  const text = `Viewed image file successfully\n{"mimeType":"image/png","data":"${PNG_B64}"}`;
  const result = convertMessages([{ role: 1, content: [new LanguageModelTextPart(text)] }], VISION);
  assert.strictEqual(result.length, 1);
  const imageParts = result[0].content.filter((part) => part.type === 'image_url');
  assert.strictEqual(imageParts.length, 1);
  assert.strictEqual(imageParts[0].image_url.url, `data:image/png;base64,${PNG_B64}`);
  const textPart = result[0].content.find((part) => part.type === 'text');
  assert.ok(!textPart.text.includes(PNG_B64), 'base64 must not stay in the text part');
});

test('truncated payload is reported instead of dumped', () => {
  const text = `{"mimeType":"image/png","data":"${PNG_B64}${'A'.repeat(300)}`;
  const result = convertMessages([toolMessage([new LanguageModelTextPart(text)])], VISION);
  assert.strictEqual(imageUrls(result).length, 0);
  assert.match(result[0].content, /image truncated by the host/);
});

test('tool result content given as a plain string', () => {
  const result = convertMessages(
    [{ role: 1, content: [new LanguageModelToolResultPart('call_1', `{"mimeType":"image/png","data":"${PNG_B64}"}`)] }],
    VISION
  );
  assert.strictEqual(imageUrls(result).length, 1);
});

test('object carrying a $mid marker before mimeType', () => {
  const result = convertMessages([toolMessage([{ $mid: 24, mimeType: 'image/png', data: PNG_B64 }])], VISION);
  assert.strictEqual(imageUrls(result).length, 1);
});

test('text carrying a $mid marker before mimeType', () => {
  const text = `Viewed image file successfully.\n{"$mid":24,"mimeType":"image/png","data":"${PNG_B64}"}`;
  const result = convertMessages([toolMessage([new LanguageModelTextPart(text)])], VISION);
  assert.strictEqual(imageUrls(result).length, 1);
  assert.ok(!result[0].content.includes(PNG_B64));
});

test('diagnostics record which part shapes arrived', () => {
  convertMessages([toolMessage([new LanguageModelTextPart(`{"mimeType":"image/png","data":"${PNG_B64}"}`)])], VISION);
  assert.ok(logs.some((line) => line.includes('image sources:') && line.includes('image(in text: image/png)')));
  assert.ok(logs.some((line) => line.includes('incoming (') && line.includes('ToolResultPart')));
});

let failed = 0;
for (const { name, fn } of cases) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL ${name}\n     ${error.message}`);
  }
}
console.log(failed === 0 ? `\n${cases.length} passed` : `\n${failed} of ${cases.length} failed`);
process.exitCode = failed === 0 ? 0 : 1;
