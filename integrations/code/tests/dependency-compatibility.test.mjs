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
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { buildSync } from "esbuild";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import * as tar from "tar";

const require = createRequire(import.meta.url);
const directory = fileURLToPath(new URL("../", import.meta.url));
const clientRequire = createRequire(
  require.resolve("vscode-languageclient/node"),
);

function clientModule(name, vscode) {
  const file = clientRequire.resolve(`../common/${name}`);
  const require = createRequire(file);
  const module = { exports: {} };
  vm.runInNewContext(readFileSync(file, "utf8"), {
    module,
    exports: module.exports,
    require: name => name === "vscode" ? vscode : require(name),
  }, { filename: file });
  return module.exports;
}

const archiveCode = buildSync({
  entryPoints: [join(directory, "src/extension/studio/archive.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
}).outputFiles[0].text;
const archive = { exports: {} };
vm.runInNewContext(archiveCode, {
  module: archive,
  exports: archive.exports,
  require,
  process,
  Buffer,
  URL,
  TextEncoder,
  TextDecoder,
  ReadableStream,
  WritableStream,
  TransformStream,
  CompressionStream,
  DecompressionStream,
  crypto: globalThis.crypto,
  setTimeout,
  clearTimeout,
  console,
});

test("language-client filters registered file rename globs", async () => {
  const requests = [];
  const vscode = {
    FileType: { File: 1, Directory: 2 },
    workspace: {
      onWillRenameFiles: () => ({ dispose() {} }),
      fs: { stat: async () => ({ type: 1 }) },
    },
  };
  const { WillRenameFilesFeature } = clientModule("fileOperations", vscode);
  const feature = new WillRenameFilesFeature({
    middleware: {},
    code2ProtocolConverter: {
      asWillRenameFilesParams: event => ({
        files: event.files.map(file => ({
          oldUri: file.oldUri.toString(),
          newUri: file.newUri.toString(),
        })),
      }),
    },
    protocol2CodeConverter: { asWorkspaceEdit: edit => edit },
    sendRequest: async (type, params) => {
      requests.push({ method: type.method, params });
      return { documentChanges: [] };
    },
  });
  feature.register({
    id: "markdown-renames",
    registerOptions: {
      filters: [{
        scheme: "file",
        pattern: {
          glob: "**/*.{md,markdown}",
          matches: "file",
          options: { ignoreCase: true },
        },
      }],
    },
  });
  const paths = [
    "/docs/index.md", "/docs/.hidden.md", "/docs/guide.MARKDOWN",
    "C:\\docs\\windows.md", "/docs/image.png",
  ];
  const uri = path => ({
    fsPath: path, scheme: "file", toString: () => pathToFileURL(path).href,
  });
  const files = paths.map(path => ({
    oldUri: uri(path), newUri: uri(`${path}.renamed`),
  }));
  const edit = await feature.waitUntil({ files });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "workspace/willRenameFiles");
  assert.deepEqual(
    requests[0].params.files.map(file => file.oldUri),
    paths.slice(0, 4).map(path => uri(path).toString()),
  );
  assert.deepEqual(edit, { documentChanges: [] });
  feature.clear();
});

test("language-client relative globs stay inside their base directory", () => {
  const { matchGlobPattern } = clientModule("utils/globPattern", {
    Uri: {
      parse: value => {
        const url = new URL(value);
        return {
          path: url.pathname,
          with: ({ path }) => ({ fsPath: decodeURIComponent(path) }),
        };
      },
    },
  });
  const pattern = { baseUri: "file:///docs", pattern: "**/*.md" };
  assert(matchGlobPattern(pattern, { fsPath: "/docs/guide/index.md" }));
  assert(!matchGlobPattern(pattern, { fsPath: "/other/index.md" }));
  assert(!matchGlobPattern(pattern, { fsPath: "/docs/image.png" }));
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "studio-archives-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, "target");
  await mkdir(target);
  return { root, target };
}

async function zip(file, name) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    useWebWorkers: false,
  });
  await writer.add(name, new TextReader("native binary"));
  await writeFile(file, await writer.close());
}

test("upgraded archive libraries extract ZIP and gzip TAR files", async t => {
  const { root, target } = await fixture(t);
  const zipFile = join(root, "studio.zip");
  await zip(zipFile, "bin/zensical-studio.exe");
  await archive.exports.extract(zipFile, target);
  assert.equal(
    await readFile(join(target, "bin/zensical-studio.exe"), "utf8"),
    "native binary",
  );
  const source = join(root, "source");
  await mkdir(source);
  await writeFile(join(source, "zensical-studio"), "native binary");
  const tarFile = join(root, "studio.tar.gz");
  await tar.create({ cwd: source, file: tarFile, gzip: true }, [
    "zensical-studio",
  ]);
  await archive.exports.extract(tarFile, target);
  assert.equal(
    await readFile(join(target, "zensical-studio"), "utf8"), "native binary",
  );
});

test("ZIP extraction rejects entries outside the target directory", async t => {
  const { root, target } = await fixture(t);
  const file = join(root, "invalid.zip");
  await zip(file, "../outside");
  await assert.rejects(archive.exports.extract(file, target));
  await assert.rejects(readFile(join(root, "outside")), { code: "ENOENT" });
});
