// c.js (Cコンパイラ) のテスト。コンパイル結果をrunnerで実行して確認する
"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const R = require("../docs/runner.js");
const { CCompiler } = require("../docs/c.js");

/** Cソースをコンパイルして実行し {asm, state, result} を返す */
function runC(src, { inputs = Array(16).fill(false), beforeStep = null } = {}) {
    const asm = new CCompiler().compile(src);
    const state = R.createState();
    const code = R.parseAsmText(asm);
    const labels = R.buildLabels(code);
    let output = "";
    let result;
    // I/O同期を挟みながら1命令ずつ実行 (RUN相当)
    for (let i = 0; i < 1_000_000; i++) {
        R.syncIO(state.memory, inputs);
        if (beforeStep) beforeStep(state);
        result = R.step(state, code, labels);
        output += result.output;
        if (result.done) break;
    }
    R.syncIO(state.memory, inputs);
    return { asm, state, result: { ...result, output } };
}

describe("Cコンパイラ基本", () => {
    it("変数・演算・printf", () => {
        const { result } = runC(`
            int main() {
                int a = 10;
                int b = 20;
                printf("%d", a + b);
            }
        `);
        assert.equal(result.output, "30");
    });

    it("whileループ", () => {
        const { result } = runC(`
            int main() {
                int i = 0;
                int sum = 0;
                while (i < 5) {
                    sum = sum + i;
                    i = i + 1;
                }
                printf("%d", sum);
            }
        `);
        assert.equal(result.output, "10");
    });

    it("if/else", () => {
        const src = (v) => `
            int main() {
                int a = ${v};
                if (a > 5) { printf("big"); } else { printf("small"); }
            }`;
        assert.equal(runC(src(9)).result.output, "big");
        assert.equal(runC(src(3)).result.output, "small");
    });

    it("配列とポインタ", () => {
        const { result } = runC(`
            int main() {
                int a[3];
                a[0] = 10; a[1] = 20; a[2] = 30;
                printf("%d", a[0] + a[1] + a[2]);
            }
        `);
        assert.equal(result.output, "60");
    });

    it("関数呼び出し (引数・戻り値はグローバル変数経由)", () => {
        const { result } = runC(`
            int arg;
            int ret;
            int dbl() { ret = arg * 2; }
            int main() {
                arg = 21;
                dbl();
                printf("%d", ret);
            }
        `);
        assert.equal(result.output, "42");
    });

    it("ポインタの参照・間接参照", () => {
        const { result } = runC(`
            int main() {
                int x = 5;
                int *p = &x;
                printf("%d", *p);
            }
        `);
        assert.equal(result.output, "5");
    });

    it("#defineと文字列リテラル出力", () => {
        const { result } = runC(`
            #define N 5
            int main() {
                printf("%d", N);
                printf(" Hello");
            }
        `);
        assert.equal(result.output, "5 Hello");
    });
});

describe("シフト (shl/shrを出力しない)", () => {
    it("定数シフト", () => {
        const { asm, result } = runC(`
            int main() {
                int a = 15;
                printf("%d", a << 2); printf(" "); printf("%d", a >> 2);
            }
        `);
        assert.equal(result.output, "60 3");
        assert.ok(!/^\s*(shl|shr)\b/m.test(asm), asm);
    });

    it("変数シフト", () => {
        const { asm, result } = runC(`
            int main() {
                int a = 3;
                int n = 4;
                int b = 200;
                int m = 3;
                printf("%d", a << n); printf(" "); printf("%d", b >> m);
            }
        `);
        assert.equal(result.output, "48 25");
        assert.ok(!/^\s*(shl|shr)\b/m.test(asm), asm);
    });

    it("複合代入と8以上シフト・0シフト", () => {
        const { result } = runC(`
            int main() {
                int x = 7;
                x <<= 1;
                int n = 2;
                x >>= n;
                int y = 255;
                printf("%d", x); printf(" "); printf("%d", y << 8); printf(" "); printf("%d", 7 << 0);
            }
        `);
        assert.equal(result.output, "3 0 7");
    });
});

describe("I/Oレジスタ (マクロ)", () => {
    it("DDRA/PORTA/PINBが実アドレスに届く", () => {
        const inputs = Array(16).fill(false);
        inputs[15] = true; // PB7
        const { state } = runC(`
            int main() {
                DDRA = 255;
                DDRB = 127;
                PORTA = 7;
            }
        `, { inputs });
        assert.equal(state.memory[R.IO_ADDR.DDRA], 255);
        assert.equal(state.memory[R.IO_ADDR.DDRB], 127);
        assert.equal(state.memory[R.IO_ADDR.PORTA], 7);
        assert.equal(state.memory[R.IO_ADDR.PINB], 128); // PB7は入力なので読める
    });

    it("*(int*)0xNN は直接アドレス (間接参照ではない)", () => {
        const { state } = runC(`
            int main() {
                *(int *)0x02 = 123;
            }
        `);
        assert.equal(state.memory[0x02], 123);
        assert.equal(state.memory[0x00], 0);
    });
});
