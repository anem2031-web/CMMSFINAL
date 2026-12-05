import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import vm from "node:vm";
import ts from "typescript";
import * as transfers from "../../_core/storage-transfer";

// Exercise the actual registered callback without starting Express, loading the
// application environment, or contacting a database/storage service.
const source = ts.createSourceFile("index.ts", readFileSync("server/_core/index.ts", "utf8"), ts.ScriptTarget.Latest, true);
let callback = "";
function visit(node: ts.Node) {
  if (ts.isCallExpression(node) && node.expression.getText(source) === "app.get"
    && (node.arguments[0] as ts.StringLiteral)?.text === "/api/media") {
    callback = node.arguments[1].getText(source);
  }
  ts.forEachChild(node, visit);
}
visit(source);
if (!callback) throw new Error("The registered /api/media callback was not found");
const callbackJs = ts.transpileModule(`(${callback})`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

export class MediaResponse extends Writable {
  readonly headers: Record<string, string> = {};
  readonly chunks: Buffer[] = [];
  readonly jsonBodies: unknown[] = [];
  readonly errors: Error[] = [];
  headersSent = false;
  statusCode = 200;

  constructor() {
    super();
    this.on("error", error => this.errors.push(error));
  }

  get body() { return Buffer.concat(this.chunks).toString("utf8"); }
  setHeader(name: string, value: string) { this.headers[name] = value; return this; }
  status(code: number) { this.statusCode = code; return this; }
  json(body: unknown) { this.jsonBodies.push(body); this.end(JSON.stringify(body)); return this; }
  _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    this.headersSent = true;
    this.chunks.push(Buffer.from(chunk));
    this.emit("fixture-chunk");
    done();
  }
}

export function mediaRequest(query: Record<string, unknown>) {
  return Object.assign(new EventEmitter(), { query });
}

export function loadMediaHandler(context: Record<string, unknown>) {
  return vm.runInNewContext(callbackJs, {
    ...transfers, AbortController, Buffer, encodeURIComponent, pipeline,
    setTimeout, clearTimeout,
    console: { error: () => {}, warn: () => {}, info: () => {} },
    ...context,
  }) as (req: ReturnType<typeof mediaRequest>, res: MediaResponse) => Promise<void>;
}
