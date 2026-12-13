import assert from "node:assert/strict";
import { test } from "node:test";

import { enclosingSymbol } from "../../../../skills/dispatch/scripts/toolkit/domain/code-symbol.ts";

const MARK = "<<";

/** The symbol around the one line of `source` that ends in `<<`; the marker never reaches the scanner. */
const symbolAt = (file: string, source: string) => {
  const lines = source.split("\n");
  const index = lines.findIndex((line) => line.endsWith(MARK));
  assert.notEqual(index, -1, "source needs one marked line");

  return enclosingSymbol(
    file,
    lines
      .map((line, at) => (at === index ? line.slice(0, -MARK.length) : line))
      .join("\n"),
    index + 1
  );
};

test("a finding on the declaration line names that declaration", () => {
  assert.equal(
    symbolAt("src/a.ts", "export class Cache {\n  get(key) {<<\n  }\n}"),
    "Cache.get"
  );
  assert.equal(
    symbolAt("src/a.ts", "export async function load() {<<\n}"),
    "load"
  );
});

test("top-level code after a class, indented or not, is not a member of it", () => {
  const indented = [
    "class Cache {",
    "  get() {",
    "    return 1;",
    "  }",
    "}",
    "const cfg = {",
    "  key: 1,<<",
    "};",
  ].join("\n");

  const unindented = ["class Cache {", "  get() {}", "}", "run();<<"].join(
    "\n"
  );

  assert.equal(symbolAt("src/a.ts", indented), undefined);
  assert.equal(symbolAt("src/a.ts", unindented), undefined);
});

test("sibling methods at one indent never capture each other", () => {
  const source = [
    "class Cache {",
    "  first() {",
    "    one();",
    "  }",
    "  second() {",
    "    two();<<",
    "  }",
    "}",
  ].join("\n");

  assert.equal(symbolAt("src/a.ts", source), "Cache.second");
});

test("a nested declaration joins the chain outermost first", () => {
  const source = [
    "function outer() {",
    "  const inner = () => {",
    "    work();<<",
    "  };",
    "}",
  ].join("\n");

  assert.equal(symbolAt("src/a.ts", source), "outer.inner");
});

test("control-flow blocks inside a method are not declarations", () => {
  const source = [
    "class Cache {",
    "  get(key) {",
    "    if (key) {",
    "      for (const x of key) {",
    "        use(x);<<",
    "      }",
    "    }",
    "  }",
    "}",
  ].join("\n");

  assert.equal(symbolAt("src/a.ts", source), "Cache.get");
});

test("a multi-line signature does not hide its declaration from the body", () => {
  const source = [
    "export const load = async (",
    "  key: string",
    ") => {",
    "  use(key);<<",
    "};",
  ].join("\n");

  assert.equal(symbolAt("src/a.ts", source), "load");
});

test("comment and blank lines inside a body keep the enclosing symbol", () => {
  const source = [
    "class Cache {",
    "  get(key) {",
    "    one();",
    "",
    "    // note<<",
    "    two();",
    "  }",
    "}",
  ].join("\n");

  assert.equal(symbolAt("src/a.ts", source), "Cache.get");
  assert.equal(
    symbolAt(
      "src/a.ts",
      source.replace("// note<<", "// note").replace("one();", "one();<<")
    ),
    "Cache.get"
  );
});

test("a comment line between sibling bodies never sets the indent", () => {
  const source = [
    "def run():",
    "    one()",
    "# top comment",
    "    two()<<",
  ].join("\n");

  assert.equal(symbolAt("tool.py", source), "run");
});

test("a source with a NUL byte has no symbol", () => {
  assert.equal(
    enclosingSymbol("src/a.ts", "class A {\n  m() {\0}\n}", 2),
    undefined
  );
});

test("an unlisted extension, a missing line and an empty source have no symbol", () => {
  assert.equal(enclosingSymbol("notes.md", "class A {\n  x\n}", 2), undefined);
  assert.equal(enclosingSymbol("src/a.ts", "class A {\n  x\n}", 99), undefined);
  assert.equal(enclosingSymbol("src/a.ts", "class A {\n  x\n}", 0), undefined);
  assert.equal(enclosingSymbol("src/a.ts", "", 1), undefined);
});

test("inserting lines above a declaration keeps its symbol", () => {
  const body = ["class Cache {", "  get() {", "    work();<<", "  }", "}"];
  const before = symbolAt("src/a.ts", body.join("\n"));

  for (const count of [10, 25, 40]) {
    const padding = Array.from(
      { length: count },
      (_, i) => `const x${i} = ${i};`
    );

    assert.equal(
      symbolAt("src/a.ts", [...padding, ...body].join("\n")),
      before
    );
  }
});

test("CRLF sources scan like LF sources", () => {
  assert.equal(
    enclosingSymbol(
      "src/a.ts",
      "class A {\r\n  m() {\r\n    x();\r\n  }\r\n}",
      3
    ),
    "A.m"
  );
});

test("Python names classes and methods by indentation", () => {
  const source = [
    "class Repo:",
    "    @property",
    "    def items(self):",
    "        return [<<",
    "            1,",
    "        ]",
    "",
    "    def other(self):",
    "        pass",
  ].join("\n");

  assert.equal(symbolAt("repo.py", source), "Repo.items");
});

test("Ruby names modules, classes and methods", () => {
  const source = [
    "module Billing",
    "  class Invoice",
    "    def total",
    "      lines.sum<<",
    "    end",
    "",
    "    def tax",
    "    end",
    "  end",
    "end",
  ].join("\n");

  assert.equal(symbolAt("invoice.rb", source), "Billing.Invoice.total");
});

test("Go names a method by its receiver type", () => {
  const source = [
    "package main",
    "",
    "func (s *Server) Handle(w http.ResponseWriter) {",
    "\tw.WriteHeader(200)<<",
    "}",
    "",
    "func helper() {",
    "}",
  ].join("\n");

  assert.equal(symbolAt("main.go", source), "Server.Handle");
});

test("Rust names impl blocks by the implemented type", () => {
  const source = [
    "impl<T> Display for Wrapper<T> {",
    "    fn fmt(&self, f: &mut Formatter) -> Result {",
    '        write!(f, "x")<<',
    "    }",
    "}",
  ].join("\n");

  assert.equal(symbolAt("lib.rs", source), "Wrapper.fmt");
});

test("Java and C# name types and methods, skipping control blocks", () => {
  const java = [
    "public class Cache {",
    "    @Override",
    "    public String get(String key) throws IOException {",
    "        if (key == null) {",
    "            return null;<<",
    "        }",
    "        return key;",
    "    }",
    "}",
  ].join("\n");

  assert.equal(symbolAt("Cache.java", java), "Cache.get");

  const csharp = [
    "namespace App.Data",
    "{",
    "    internal sealed class Store",
    "    {",
    "        public async Task<int> CountAsync()",
    "        {",
    "            return await db.Count();<<",
    "        }",
    "    }",
    "}",
  ].join("\n");

  assert.equal(symbolAt("Store.cs", csharp), "App.Data.Store.CountAsync");
});

test("C++ names classes and methods", () => {
  const source = [
    "class Cache {",
    "public:",
    "    int get(int key) const {",
    "        return key;<<",
    "    }",
    "};",
  ].join("\n");

  assert.equal(symbolAt("cache.cpp", source), "Cache.get");
});

test("Swift and Kotlin name types and functions", () => {
  const swift = [
    "struct Cache {",
    "    func get(key: String) -> Int {",
    "        return 1<<",
    "    }",
    "}",
  ].join("\n");

  assert.equal(symbolAt("Cache.swift", swift), "Cache.get");

  const kotlin = [
    "class Cache {",
    "    fun String.shout(): String {",
    "        return uppercase()<<",
    "    }",
    "}",
  ].join("\n");

  assert.equal(symbolAt("Cache.kt", kotlin), "Cache.shout");
});
