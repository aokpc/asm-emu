// 静的ファイル間の整合性 (キャッシュ対策の ?v= など) のテスト
"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const DOCS = path.join(__dirname, "..", "docs");
const read = (name) => fs.readFileSync(path.join(DOCS, name), "utf8");

describe("キャッシュ対策 ?v=", () => {
    it("index.html / c.html / script.js のバージョンが一致する", () => {
        const versions = new Set();
        for (const m of read("index.html").matchAll(/\?v=([\w-]+)/g)) versions.add(m[1]);
        for (const m of read("c.html").matchAll(/\?v=([\w-]+)/g)) versions.add(m[1]);
        const m = read("script.js").match(/ASSET_VERSION = "([\w-]+)"/);
        assert.ok(m, "ASSET_VERSION が script.js にある");
        versions.add(m[1]);
        assert.equal(versions.size, 1, [...versions].join(", "));
    });

    it("index.html が runner.js -> script.js の順に読む", () => {
        const html = read("index.html");
        assert.ok(html.indexOf('src="./runner.js') < html.indexOf('src="./script.js'));
    });
});

describe("exampleメニュー", () => {
    it("メニューのファイルが全て存在し、dodge-gameを含む", () => {
        const script = read("script.js");
        const files = [...script.matchAll(/\["([\w-]+\.hf)",/g)].map((m) => m[1]);
        assert.ok(files.includes("dodge.hf"));
        for (const f of files) {
            assert.ok(fs.existsSync(path.join(DOCS, "example", f)), f);
        }
    });
});
