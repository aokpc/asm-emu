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

describe("game/", () => {
    const game = fs.readFileSync(path.join(DOCS, "game", "index.html"), "utf8");

    it("iframeで../index.htmlをsandboxなしで埋め込む", () => {
        const m = game.match(/<iframe[^>]*>/);
        assert.ok(m, "iframeがある");
        assert.match(m[0], /src="\.\.\/index\.html\?v=[\w-]+"/);
        assert.doesNotMatch(m[0], /sandbox/);
    });

    it("iframeの?v=が他と一致する", () => {
        const v = game.match(/\.\.\/index\.html\?v=([\w-]+)/)[1];
        const scriptV = read("script.js").match(/ASSET_VERSION = "([\w-]+)"/)[1];
        assert.equal(v, scriptV);
    });

    it("3ミッションとクリアpt・禁止命令が定義されている", () => {
        for (const text of ["clearPt: 1000", "clearPt: 2000", "clearPt: 400000",
            'forbidden: ["sub", "sbc", "neg"]', 'forbidden: ["mul"]']) {
            assert.ok(game.includes(text), text);
        }
    });

    it("script.jsがAsmEmu APIを公開している", () => {
        const script = read("script.js");
        assert.match(script, /window\.AsmEmu = \{/);
        for (const key of ["getAsm", "reset:", "runSync"]) {
            assert.ok(script.includes(key), key);
        }
    });
});

describe("game/ スコア判定", () => {
    const game = fs.readFileSync(path.join(DOCS, "game", "index.html"), "utf8");

    it("スコア判定はミッション側で定義され、素数だけRC合計", () => {
        assert.ok(game.includes("score: (totalRc, count) => 1000 - totalRc / count"));
        assert.ok(game.includes("score: (totalRc, count) => 2000 - totalRc / count"));
        assert.ok(game.includes("score: (totalRc, count) => 400000 - totalRc"));
        assert.ok(game.includes("const score = current.score(totalRc, cases.length)"));
    });
});

describe("game/ 解答ボタン", () => {
    const game = fs.readFileSync(path.join(DOCS, "game", "index.html"), "utf8");

    it("confirm2回を経て解答で書き換える", () => {
        assert.ok(game.includes('id="answerBtn"'));
        assert.ok(game.includes("解答を見る"));
        assert.ok(game.includes('confirm("諦めて解答を見ますか？")'));
        assert.ok(game.includes('confirm("現在のコードを解答で書き換えますか？")'));
        assert.ok(game.includes("loadCode(current.answer)"));
        assert.equal(game.match(/answer: asmRows\(/g).length, 6);
    });
});

describe("game/ mulテストケース", () => {
    const game = fs.readFileSync(path.join(DOCS, "game", "index.html"), "utf8");

    it("ハードコードされた乱数の組が100件ある", () => {
        const table = game.match(/const MUL_CASES = \[([\s\S]*?)\];/)[1];
        const pairs = [...table.matchAll(/\[(\d+), (\d+)\]/g)];
        assert.equal(pairs.length, 100);
        for (const [, a, b] of pairs) {
            assert.ok(Number(a) <= 255 && Number(b) <= 255);
        }
        assert.ok(game.includes("makeCases: () => MUL_CASES.map(([a, b]) => {"));
    });
});

describe("game/ 素数α・β", () => {
    const game = fs.readFileSync(path.join(DOCS, "game", "index.html"), "utf8");

    it("3がα、4がβでクリアpt400000・出力判定", () => {
        assert.ok(game.includes('title: "3. 素数判定プログラムα"'));
        assert.ok(game.includes('title: "4. 素数判定プログラムβ"'));
        assert.ok(game.includes('id: "prime-beta"'));
        assert.ok(game.includes("expectedOutput:"));
        assert.ok(game.includes("maxRc: 400_000"));
        assert.ok(game.includes(".filter(isPrime).join(\",\")"));
        // βはMUL_CASESではなくMISSIONS内 (αより後) にある
        assert.ok(game.indexOf("素数判定プログラムβ") >
            game.indexOf("素数判定プログラムα"));
    });
});

describe("game/ 16bit加算・乗算", () => {
    const game = fs.readFileSync(path.join(DOCS, "game", "index.html"), "utf8");

    it("ミッション5・6とハードコード100組ずつ", () => {
        assert.ok(game.includes('title: "5. 16bit加算"'));
        assert.ok(game.includes('title: "6. 16bit乗算"'));
        for (const name of ["ADD16_CASES", "MUL16_CASES"]) {
            const table = game.match(
                new RegExp(`const ${name} = \\[([\\s\\S]*?)\\];`))[1];
            const pairs = [...table.matchAll(/\[(\d+), (\d+)\]/g)];
            assert.equal(pairs.length, 100, name);
            for (const [, a, b] of pairs) {
                assert.ok(Number(a) <= 65535 && Number(b) <= 65535);
            }
        }
        assert.ok(game.includes("expectedBytes:"));
        // ビッグエンディアン指定
        assert.ok(game.includes("0x10: a >> 8, 0x11: a & 0xff"));
    });
});
