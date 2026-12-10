// runner.js (CPU実行ロジック) のテスト
// 実行: node --test  (リポジトリルートで)
"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const R = require("../docs/runner.js");

/** asmテキストを最後まで実行して {state, result} を返す */
function runAsm(text, init) {
    const state = R.createState(init);
    const result = R.run(state, R.parseAsmText(text));
    return { state, result };
}

describe("createState / memory Proxy", () => {
    it("初期状態", () => {
        const s = R.createState();
        assert.equal(s.pc, 0);
        assert.equal(s.sp, 255);
        assert.equal(s.rc, 0);
        assert.equal(s.fastMode, false);
        assert.equal(s.memory.length, 256);
    });

    it("memoryはUint8Arrayとして使える", () => {
        const s = R.createState();
        assert.ok(s.memory instanceof Uint8Array);
        s.memory[0x10] = 42;
        assert.equal(Array.from(s.memory)[0x10], 42);
        assert.deepEqual([...s.memory.slice(0x10, 0x12)], [42, 0]);
        s.memory.set([1, 2, 3], 0x20);
        assert.deepEqual([...s.memory.slice(0x20, 0x23)], [1, 2, 3]);
        s.memory.fill(9);
        assert.equal(s.memory[100], 9);
    });

    it("0x07に0x71でfastMode、0x00で戻る、それ以外は不変", () => {
        const s = R.createState();
        s.memory[0x07] = 0x71;
        assert.equal(s.fastMode, true);
        assert.equal(s.memory[0x07], 0x71); // 読むと書いた値がそのまま読める
        s.memory[0x07] = 0x55;
        assert.equal(s.fastMode, true);
        s.memory[0x07] = 0x00;
        assert.equal(s.fastMode, false);
        s.memory[0x07] = 0x55;
        assert.equal(s.fastMode, false);
    });

    it("初期メモリの0x07が0x71ならfastModeで開始", () => {
        const memory = Array(256).fill(0);
        memory[0x07] = 0x71;
        assert.equal(R.createState({ memory }).fastMode, true);
    });

    it("fill/setはProxyのtrapを通らない (既知の仕様)", () => {
        const s = R.createState();
        s.memory.fill(0x71);
        assert.equal(s.memory[0x07], 0x71);
        assert.equal(s.fastMode, false);
    });

    it("命令経由の書き込みでも切り替わる", () => {
        const { state } = runAsm("mov 0x07 #0x71\nmov 0x10 #1");
        assert.equal(state.fastMode, true);
        const { state: s2 } = runAsm("mov 0x07 #0x71\nmov 0x07 #0");
        assert.equal(s2.fastMode, false);
    });
});

describe("step / run", () => {
    it("mov/add/sub/mulと即値・文字リテラル", () => {
        const { state } = runAsm(`
            mov 0x10 #10
            add 0x10 #5
            sub 0x10 #3
            mul 0x10 #2
            mov 0x11 "A"
        `);
        assert.equal(state.memory[0x10], 24);
        assert.equal(state.memory[0x11], 65);
        assert.equal(state.rc, 5);
    });

    it("間接参照 *0xNN", () => {
        const { state } = runAsm(`
            mov 0x10 #0x20
            mov *0x10 #7
            mov 0x11 *0x10
        `);
        assert.equal(state.memory[0x20], 7);
        assert.equal(state.memory[0x11], 7);
    });

    it("cmpでZF/CF、jz/jc", () => {
        const { state, result } = runAsm(`
            mov 0x10 #5
            cmp 0x10 #5
            jz EQ
            mov 0x11 #1
            jmp END
            EQ:
            mov 0x11 #2
            cmp 0x10 #9
            jc LT
            mov 0x12 #1
            jmp END
            LT:
            mov 0x12 #2
            END:
        `);
        assert.equal(result.reason, "end");
        assert.equal(state.memory[0x11], 2);
        assert.equal(state.memory[0x12], 2);
    });

    it("call/retとpush/pop", () => {
        const { state } = runAsm(`
            mov 0x10 #3
            call DOUBLE
            push 0x10
            mov 0x10 #0
            pop 0x11
            jmp END
            DOUBLE:
            add 0x10 0x10
            ret
            END:
        `);
        assert.equal(state.memory[0x10], 0);
        assert.equal(state.memory[0x11], 6);
        assert.equal(state.sp, 255);
    });

    it("printn/printc", () => {
        const { result } = runAsm('mov 0x10 #42\nprintn 0x10\nprintc "!"\nprintc #10');
        assert.equal(result.output, "42!\n");
    });

    it("ラベル行・空行はstepで飛ばされる (1 step = 1命令)", () => {
        const code = R.parseAsmText("LOOP:\n\nmov 0x10 #1");
        const s = R.createState();
        const r = R.step(s, code);
        assert.equal(r.op, "mov");
        assert.equal(s.rc, 1);
    });

    it("未定義ラベルはWARNを出して終了", () => {
        const { result } = runAsm("jmp NOWHERE");
        assert.equal(result.reason, "end");
        assert.ok(result.logs.some((l) => l.includes("UNKNOWN LABEL")));
    });

    it("runの上限でlimit", () => {
        const s = R.createState();
        const result = R.run(s, R.parseAsmText("LOOP:\njmp LOOP"), { maxRc: 1000 });
        assert.equal(result.reason, "limit");
        assert.equal(s.rc, 1001); // maxRcを「超えたら」打ち切る
    });

    it("randは0..255 (Math.randomを固定)", () => {
        const orig = Math.random;
        Math.random = () => 0.5;
        try {
            const { state } = runAsm("rand 0x10");
            assert.equal(state.memory[0x10], 128);
        } finally {
            Math.random = orig;
        }
    });
});

describe("#string", () => {
    it("引用符を除いて格納し、終端0、RCも増える、フラグ不変", () => {
        const s = R.createState();
        s.zf = 1;
        const code = [["#string", '"Hello"', "0x20"]];
        const r = R.step(s, code);
        assert.deepEqual([...s.memory.slice(0x20, 0x26)], [72, 101, 108, 108, 111, 0]);
        assert.equal(s.rc, 1);
        assert.equal(s.zf, 1);
        assert.equal(r.done, false);
    });

    it("0x07に'q'(0x71)を書くとfastModeになる", () => {
        const s = R.createState();
        R.step(s, [["#string", '"q"', "0x07"]]);
        assert.equal(s.memory[0x07], 0x71);
        assert.equal(s.fastMode, true);
    });
});

describe("syncIO", () => {
    it("PINは入力ピンのみ反映、PORTはマスクなしでOUTへ", () => {
        const s = R.createState();
        s.memory[R.IO_ADDR.DDRA] = 0b00001111; // PA0-3出力, PA4-7入力
        s.memory[R.IO_ADDR.PORTA] = 0xff;
        const inputs = Array(16).fill(true);
        const outputs = R.syncIO(s.memory, inputs);
        assert.equal(s.memory[R.IO_ADDR.PINA], 0b11110000);
        assert.deepEqual(outputs.slice(0, 8), Array(8).fill(true));
    });

    it("PINへの書き込みは次の同期で上書きされる", () => {
        const s = R.createState();
        s.memory[R.IO_ADDR.PINA] = 0xff;
        R.syncIO(s.memory, Array(16).fill(false));
        assert.equal(s.memory[R.IO_ADDR.PINA], 0);
    });
});
