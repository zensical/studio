/*
 * Copyright (c) 2026 Zensical and contributors
 *
 * SPDX-License-Identifier: MIT
 * All contributions are certified under the DCO
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to
 * deal in the Software without restriction, including without limitation the
 * rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
 * sell copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NON-INFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
 * FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
 * IN THE SOFTWARE.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { buildSync } from "esbuild";

const require = createRequire(import.meta.url);
const directory = fileURLToPath(new URL("../", import.meta.url));
const bundle = name => buildSync({
  entryPoints: [`${directory}/src/${name}.ts`],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  external: ["vscode"],
}).outputFiles[0].text;
const previewCode = bundle("preview");
const protocolCode = bundle("preview-messages");

function load(code, vscode = {}) {
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    require: name => name === "vscode" ? vscode : require(name),
    process,
    Buffer,
    URL,
    console,
    setTimeout,
    clearTimeout,
  });
  return module.exports;
}

class Emitter {
  listeners = new Set();
  event = callback => {
    this.listeners.add(callback);
    return { dispose: () => this.listeners.delete(callback) };
  };

  fire(value) {
    for (const listener of this.listeners) listener(value);
  }
}

class Uri {
  constructor(value) {
    this.url = new URL(value);
  }

  static parse(value) {
    return new Uri(value);
  }

  static file(value) {
    return new Uri(pathToFileURL(value).href);
  }

  static joinPath(uri, ...parts) {
    const result = new URL(uri.toString());
    result.pathname = require("node:path").posix.join(
      result.pathname, ...parts,
    );
    return new Uri(result.href);
  }

  get scheme() {
    return this.url.protocol.slice(0, -1);
  }

  get authority() {
    return this.url.host;
  }

  get path() {
    return this.url.pathname;
  }

  get query() {
    return this.url.search;
  }

  get fragment() {
    return this.url.hash;
  }

  get fsPath() {
    return fileURLToPath(this.url);
  }

  toString() {
    return this.url.href;
  }
}

const disposable = () => ({ dispose() {} });

async function fixture() {
  const commands = new Map();
  const posts = [];
  const errors = [];
  const requests = [];
  const edits = [];
  const storage = new Map();
  const root = {
    uri: Uri.parse("file:///project/docs/index.md"),
    languageId: "python-markdown",
    version: 1,
    getText: () => "{++root++}",
    offsetAt: position => position.character,
    lineAt: () => ({ text: "{++root++}" }),
  };
  const target = {
    ...root,
    uri: Uri.parse("file:///project/includes/shared.md"),
    version: 4,
  };
  const editor = {
    document: root,
    selection: { active: { line: 0, character: 0 } },
  };
  let receive;
  const panel = {
    webview: {
      options: {},
      cspSource: "vscode-webview:",
      asWebviewUri: uri => uri,
      postMessage: value => {
        posts.push(value);
        return Promise.resolve(true);
      },
      onDidReceiveMessage: callback => {
        receive = callback;
        return disposable();
      },
    },
    onDidDispose: disposable,
    reveal() {},
  };
  const vscode = {
    EventEmitter: Emitter,
    Uri,
    Position: class {
      constructor(line, character) {
        this.line = line;
        this.character = character;
      }
    },
    ViewColumn: { One: 1, Beside: 2 },
    TextEditorSelectionChangeKind: { Mouse: 2 },
    commands: {
      registerCommand: (id, callback) => {
        commands.set(id, callback);
        return disposable();
      },
    },
    workspace: {
      textDocuments: [root, target],
      workspaceFolders: [],
      onDidChangeTextDocument: disposable,
      onDidOpenTextDocument: disposable,
      openTextDocument: async uri =>
        uri.toString() === root.uri.toString() ? root : target,
      applyEdit: async edit => {
        edits.push(edit);
        return true;
      },
    },
    window: {
      activeTextEditor: editor,
      createWebviewPanel: () => panel,
      onDidChangeActiveTextEditor: disposable,
      onDidChangeTextEditorSelection: disposable,
      showErrorMessage: message => {
        errors.push(message);
      },
      showWarningMessage() {},
    },
  };
  const nativeEdit = {
    documentChanges: [{
      textDocument: { uri: target.uri.toString(), version: 4 },
      edits: [{
        range: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 10 },
        },
        newText: "root",
      }],
    }],
  };
  let onResolve = async () => nativeEdit;
  const client = {
    protocol2CodeConverter: { asWorkspaceEdit: async edit => edit },
    onNotification: disposable,
    sendNotification: async () => {},
    sendRequest: async (method, params) => {
      requests.push({ method, params });
      if (method === "zensical/preview/variants") return { variants: [] };
      if (method === "zensical/preview/resolveAction") return onResolve();
      if (method === "zensical/preview/start") return {
        session: "session",
        webviewCsp: "default-src 'none'; script-src 'nonce-__NONCE__'",
        initialUpdate: {
          session: "session",
          uri: root.uri.toString(),
          version: 1,
          html: "<p>root</p>",
          mappings: [],
          critic: { configured: "view", mode: "view", controls: true },
          nodes: [{
            htmlStart: 0,
            htmlEnd: 3,
            uri: target.uri.toString(),
            actions: [
              { id: "opaque-accept", kind: "accept" },
              { id: "opaque-reject", kind: "reject" },
            ],
          }],
        },
      };
      return undefined;
    },
  };
  const api = load(previewCode, vscode);
  api.registerPreviewCommand({
    subscriptions: [],
    extensionUri: Uri.file(directory),
    workspaceState: {
      get: key => storage.get(key),
      update: async (key, value) => storage.set(key, value),
    },
  }, () => client);
  await commands.get("zensical.preview.open")();
  for (
    let i = 0;
    i < 50 && !posts.some(message => message.type === "preview/update");
    i++
  ) {
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  const context = posts.find(message =>
    message.type === "preview/update",
  )?.update.context;
  assert(context, "Preview must publish a render context");
  return {
    commands,
    requests,
    errors,
    edits,
    target,
    context,
    receive: value => receive(value),
    setResolve: value => { onResolve = value; },
    api,
    root,
    storage,
  };
}

test(
  "native context-menu action resolves the included source " +
  "and applies a standard workspace edit",
  async () => {
    const f = await fixture();
    await f.commands.get("zensical.preview.node.accept")({
      context: f.context,
      studioNodeAccept: "opaque-accept",
    });
    assert.equal(f.edits.length, 1);
    const request = f.requests.find(request =>
      request.method === "zensical/preview/resolveAction",
    );
    assert.equal(request.params.actionId, "opaque-accept");
    assert.equal(request.params.documentVersion, 4);
    assert.equal(
      f.edits[0].documentChanges[0].textDocument.uri, f.target.uri.toString(),
    );
    assert.deepEqual(f.errors, []);
  },
);

test(
  "unknown or stale context IDs never request an edit; " +
  "changed target versions never apply one",
  async () => {
    const f = await fixture();
    await f.commands.get("zensical.preview.node.accept")({
      context: f.context,
      studioNodeAccept: "forged",
    });
    await f.commands.get("zensical.preview.node.accept")({
      context: { ...f.context, generation: "stale" },
      studioNodeAccept: "opaque-accept",
    });
    assert(!f.requests.some(request =>
      request.method === "zensical/preview/resolveAction",
    ));
    f.setResolve(async () => {
      f.target.version++;
      return { documentChanges: [] };
    });
    await f.commands.get("zensical.preview.node.accept")({
      context: f.context,
      studioNodeAccept: "opaque-accept",
    });
    assert.equal(f.edits.length, 0);
    assert(f.errors.some(message => message.includes("source changed")));
  },
);

test(
  "Critic selector persists its override and Project clears it, " +
  "including statistics context",
  async () => {
    const f = await fixture();
    await f.receive({
      type: "preview/select-critic", context: f.context, mode: "reject",
    });
    assert.equal(f.requests.at(-1).params.criticMode, "reject");
    assert.equal(
      f.api.getActivePreviewContext(f.root.uri.toString()).criticMode, "reject",
    );
    await f.receive({
      type: "preview/select-critic", context: f.context, mode: "project",
    });
    assert.equal(f.requests.at(-1).params.criticMode, null);
    assert.equal(
      f.api.getActivePreviewContext(f.root.uri.toString()).criticMode, null,
    );
  },
);

test("webview protocol rejects invalid modes and extra edit payloads", () => {
  const { decodePreviewMessage } = load(protocolCode);
  const context = {
    session: "session",
    uri: "file:///project/index.md",
    generation: "generation",
  };
  const message = { type: "preview/select-critic", context, mode: "accept" };
  assert(decodePreviewMessage(message));
  assert.equal(
    decodePreviewMessage({ ...message, mode: ["accept"] }), undefined,
  );
  assert.equal(
    decodePreviewMessage({ ...message, replacement: "untrusted edit" }),
    undefined,
  );
});

test(
  "node decoration uses native byte ranges " +
  "and supports generic element openings",
  () => {
    const html = readFileSync(`${directory}/media/preview.html`, "utf8");
    const script = html.match(
      /<script nonce="__NONCE__">([\s\S]*?)<\/script>/,
    )[1];
    const elements = new Map();
    const element = () => ({
      style: {},
      dataset: {},
      hidden: true,
      classList: { contains: () => false, add() {}, remove() {} },
      addEventListener() {},
      setAttribute() {},
      getAttribute() { return null; },
      replaceChildren(...children) { this.children = children; },
      querySelectorAll: () => [],
    });
    const document = {
      body: element(),
      documentElement: element(),
      getElementById: id => {
        if (!elements.has(id)) elements.set(id, element());
        return elements.get(id);
      },
      createElement: element,
      querySelectorAll: () => [],
    };
    const scope = vm.createContext({
      TextEncoder,
      URL,
      console,
      document,
      window: { addEventListener() {} },
      acquireVsCodeApi: () => ({ postMessage() {} }),
      MutationObserver: class { observe() {} },
    });
    vm.runInContext(script, scope);
    const source = '😀 <ins class="critic">new</ins><input type="checkbox" />';
    const firstStart = Buffer.byteLength("😀 ");
    const firstEnd = firstStart + '<ins class="critic">'.length;
    const secondStart = Buffer.byteLength(
      source.slice(0, source.indexOf("<input")),
    );
    scope.input = source;
    scope.nodes = [
      {
        htmlStart: firstStart,
        htmlEnd: firstEnd,
        actions: [{ id: "aabb:0", kind: "accept" }],
      },
      {
        htmlStart: secondStart,
        htmlEnd: Buffer.byteLength(source),
        actions: [{ id: "aabb:2", kind: "accept" }],
      },
    ];
    const decorated = vm.runInContext("decorateHtml(input, [], nodes)", scope);
    assert(decorated.includes(
      '<ins class="critic" data-studio-node="aabb:0">',
    ));
    assert(decorated.includes('data-studio-node="aabb:2"/>'));
    scope.nodes[0].actions[0].id = '" onload="forged';
    assert(!vm.runInContext(
      "decorateHtml(input, [], nodes)", scope,
    ).includes("onload"));
    vm.runInContext(
      'updateCritic({ critic: { configured: "view", mode: "view", ' +
      'controls: false } })',
      scope,
    );
    assert.equal(elements.get("preview-critic-control").style.display, "none");
    vm.runInContext(
      'updateCritic({ critic: { configured: "reject", mode: "view", ' +
      'controls: true }, criticOverride: "view" })',
      scope,
    );
    assert.equal(elements.get("preview-critic-control").style.display, "flex");
    assert.equal(
      elements.get("preview-critic").children[0].textContent,
      "Project (reject)",
    );
    assert.equal(elements.get("preview-critic").children[1].selected, true);
  },
);

test(
  "source editing requires a document synchronized by the Markdown client",
  async () => {
    const f = await fixture();
    f.target.languageId = "plaintext";
    await f.commands.get("zensical.preview.node.accept")({
      context: f.context,
      studioNodeAccept: "opaque-accept",
    });
    assert.equal(f.edits.length, 0);
    assert(!f.requests.some(request =>
      request.method === "zensical/preview/resolveAction",
    ));
    assert(f.errors.some(message => message.includes("Python Markdown")));
  },
);
