// docs/example/*.hf の形式と実行結果、dodgeゲームの挙動のテスト
"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const R = require("../docs/runner.js");

const EXAMPLE_DIR = path.join(__dirname, "..", "docs", "example");

function loadHf(name) {
    const [asm, memory, param] = fs.readFileSync(path.join(EXAMPLE_DIR, name), "utf8").split("\n");
    return { code: JSON.parse(asm), memory: JSON.parse(memory), param: JSON.parse(param) };
}

describe(".hf形式", () => {
    for (const name of fs.readdirSync(EXAMPLE_DIR).filter((f) => f.endsWith(".hf"))) {
        it(name, () => {
            const { code, memory, param } = loadHf(name);
            assert.ok(Array.isArray(code) && code.length > 0);
            assert.equal(memory.length, 256);
            for (const key of ["DT", "RC", "PC", "ZF", "CF", "SP"]) {
                assert.equal(typeof param[key], "number", key);
            }
        });
    }
});

describe("サンプル実行結果 (回帰)", () => {
    const cases = [
        // name, 出力, RC
        ["func.hf", "21", 8],
        ["mul.hf", "110", 15],
        ["sub.hf", "100", 6],
    ];
    for (const [name, output, rc] of cases) {
        it(name, () => {
            const { code, memory } = loadHf(name);
            const state = R.createState({ memory });
            const result = R.run(state, code);
            assert.equal(result.reason, "end");
            assert.equal(result.output, output);
            assert.equal(state.rc, rc);
        });
    }

    it("print.hf", () => {
        const { code, memory } = loadHf("print.hf");
        const state = R.createState({ memory });
        const result = R.run(state, code);
        assert.equal(result.reason, "end");
        assert.ok(result.output.startsWith("Hello, World!0\n"));
        assert.equal(state.rc, 724);
    });

    it("prime.hf", () => {
        const { code, memory } = loadHf("prime.hf");
        const state = R.createState({ memory });
        const result = R.run(state, code);
        assert.equal(result.reason, "end");
        assert.ok(result.output.startsWith("3 5 7 11 13 17 19 23 29 "));
        assert.equal(state.rc, 75988);
    });
});

describe("dodge-game", () => {
    /**
     * script.js の RUN 相当のtickを再現する:
     * fastModeなら無遅延区間、そうでなければ1命令だけ進めて「遅延1回」と数える。
     * 戻り値: 遅延tick数 (フレーム数とほぼ一致するはず)
     */
    function simulate({ frames, pa0 = true, randomValues = [] }) {
        const { code, memory, param } = loadHf("dodge.hf");
        const state = R.createState({ memory });
        const labels = R.buildLabels(code);
        const inputs = Array(16).fill(false);
        inputs[0] = pa0;
        const orig = Math.random;
        let ri = 0;
        Math.random = () => (ri < randomValues.length ? randomValues[ri++] : 0);
        let output = "";
        let ticks = 0;
        try {
            while (state.memory[0x14] < frames && ticks < frames * 4 + 10) {
                ticks++;
                let r;
                if (!state.fastMode) {
                    // 遅延tick: 1命令だけ。マジックが立ったら同じtickで区間へ入る (script.jsと同じ)
                    R.syncIO(state.memory, inputs);
                    r = R.step(state, code, labels);
                    output += r.output;
                    if (r.done) break;
                }
                if (state.fastMode) {
                    do {
                        R.syncIO(state.memory, inputs);
                        r = R.step(state, code, labels);
                        output += r.output;
                    } while (!r.done && state.fastMode);
                    if (r.done) break;
                }
            }
        } finally {
            Math.random = orig;
        }
        return { state, output, ticks, param };
    }

    it("DT=100 (1フレーム=遅延1命令)", () => {
        assert.equal(loadHf("dodge.hf").param.DT, 100);
    });

    it("PA0=1で右移動、端で折り返す。1フレーム=遅延1tick", () => {
        // rand=0 のままなら弾は出ない (0x00 <= 0x80)
        const { state, ticks } = simulate({ frames: 10, pa0: true });
        assert.equal(state.memory[0x14], 10); // score
        assert.equal(state.memory[0x10], 2); // x: 8 -> +10 -> 18 mod 16 = 2
        assert.equal(state.memory[0xe0 + 2], 0xee);
        assert.equal([...state.memory.slice(0xe0, 0xf0)].filter((v) => v === 0xee).length, 1);
        // 起動時の遅延tick数回 + フレーム数。1フレームに遅延が複数入っていないこと
        assert.ok(ticks <= 10 + 3, `ticks=${ticks}`);
        assert.equal(state.fastMode, false); // フレーム末尾で0x00を書いて戻っている
    });

    it("PA0=0で左移動、端で折り返す", () => {
        const { state } = simulate({ frames: 10, pa0: false });
        assert.equal(state.memory[0x10], 14); // 8 - 10 = -2 mod 16
    });

    it("rand>0x80で弾発生、再実行したrandの下位4bitの列に落ちる", () => {
        // 1フレーム目: rand=0x81/256 (>0x80) -> 再実行 0xf5 -> 列5に発生
        const seq = [0x81 / 256, 0xf5 / 256];
        const one = simulate({ frames: 1, randomValues: seq });
        assert.equal(one.state.memory[0x35], 0x88);
        const three = simulate({ frames: 3, randomValues: seq });
        assert.equal(three.state.memory[0x35], 0x00);
        assert.equal(three.state.memory[0x55], 0x88); // 毎フレーム+0x10
    });

    it("rand=0x80ちょうどでは発生しない", () => {
        const { state } = simulate({ frames: 1, randomValues: [0x80 / 256] });
        assert.equal([...state.memory.slice(0x30, 0xe0)].filter((v) => v === 0x88).length, 0);
    });

    it("0xd0行の弾の真下に移動すると敗北", () => {
        // 手動で状況を作る: プレイヤーx=8、弾を0xd9に置き、PA0=1で右へ入る
        const { code, memory } = loadHf("dodge.hf");
        const state = R.createState({ memory });
        const labels = R.buildLabels(code);
        const inputs = Array(16).fill(false);
        inputs[0] = true;
        const orig = Math.random;
        Math.random = () => 0;
        let output = "";
        try {
            // 初期化+1フレーム進める
            for (let i = 0; i < 100000 && state.memory[0x14] < 1; i++) {
                R.syncIO(state.memory, inputs);
                output += R.step(state, code, labels).output;
            }
            // プレイヤーをx=8に戻し、弾を真上+1列 (0xd9) に置く
            state.memory[0xe0 + state.memory[0x10]] = 0;
            state.memory[0x10] = 8;
            state.memory[0xe8] = 0xee;
            state.memory[0xd9] = 0x88;
            for (let i = 0; i < 100000; i++) {
                R.syncIO(state.memory, inputs);
                const r = R.step(state, code, labels);
                output += r.output;
                if (r.done) break;
            }
        } finally {
            Math.random = orig;
        }
        assert.match(output, /^GAME OVER\n\d+\n$/);
        assert.equal(state.fastMode, false);
    });
});
