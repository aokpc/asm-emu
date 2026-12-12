const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const R = require("../docs/16bit/runner.js");

function runCode(code, rodata = [], init = {}) {
    const a = R.assemble(code, rodata);
    assert.deepEqual(a.errors, []);
    const s = R.createState({ flash: a.flash, ...init });
    const r = R.run(s);
    return { a, s, r };
}

describe("16bit アセンブル", () => {
    it("命令は6バイト固定、ラベルはフラッシュアドレス", () => {
        const a = R.assemble(
            [["mov", "r1", "#1"], ["LOOP:", "", ""], ["jmp", "LOOP", ""]], []);
        assert.deepEqual(a.errors, []);
        assert.equal(a.labels.LOOP, 0x8006);
        assert.equal(a.codeEnd, 0x800c);
        assert.equal(R.disassemble(a.flash, 0x8000).text, "mov r1 #0x1");
    });
    it("rodataはコード直後、dwはBE、strは終端0", () => {
        const a = R.assemble([["halt", "", ""]],
            [["DATA", "dw", "0x1234, 5"], ["MSG", "str", "AB"]]);
        assert.equal(a.labels.DATA, a.rodataStart);
        const s = R.createState({ flash: a.flash });
        assert.equal(R.read16(s, a.labels.DATA), 0x1234);
        assert.equal(R.readByte(s, a.labels.DATA), 0x12); // BE: 上位が先
        assert.equal(R.readByte(s, a.labels.MSG + 2), 0);
    });
    it("未定義ラベル・不明命令はエラー", () => {
        const a = R.assemble([["jmp", "NOWHERE", ""], ["bogus", "", ""]], []);
        assert.equal(a.errors.length, 2);
    });
});

describe("16bit 実行", () => {
    it("ロード・ストアとBE", () => {
        const { s } = runCode([
            ["mov", "r1", "#0x1234"],
            ["store", "[0x100]", "r1"],
            ["load", "r2", "[0x100]"],
            ["loadb", "r3", "[0x100]"],
            ["loadb", "r4", "[0x101]"],
            ["halt", "", ""],
        ]);
        assert.equal(s.regs[2], 0x1234);
        assert.equal(s.regs[3], 0x12);
        assert.equal(s.regs[4], 0x34);
        assert.equal(s.ram[0x100], 0x12);
    });
    it("間接・レジスタ+レジスタ", () => {
        const { s } = runCode([
            ["mov", "r1", "#0x200"],
            ["mov", "r2", "#4"],
            ["mov", "r3", "#0xabcd"],
            ["store", "[r1+r2]", "r3"],
            ["load", "r4", "[r1+r2]"],
            ["halt", "", ""],
        ]);
        assert.equal(s.regs[4], 0xabcd);
    });
    it("演算・div/mod・asr", () => {
        const { s } = runCode([
            ["mov", "r1", "#100"],
            ["div", "r1", "#7"],       // 14
            ["mov", "r2", "#100"],
            ["mod", "r2", "#7"],       // 2
            ["mov", "r3", "#0xfff0"],  // -16
            ["asr", "r3", "#2"],       // -4
            ["mov", "r4", "#0x8000"],
            ["lsl", "r4", ""],         // 0, CF=1
            ["halt", "", ""],
        ]);
        assert.equal(s.regs[1], 14);
        assert.equal(s.regs[2], 2);
        assert.equal(s.regs[3], 0xfffc);
        assert.equal(s.regs[4], 0);
        assert.equal(s.cf, 1);
        assert.equal(s.zf, 1);
    });
    it("call/ret・push/popとSP別持ち", () => {
        const { s, r } = runCode([
            ["mov", "r1", "#5"],
            ["call", "SUB", ""],
            ["printn", "r1", ""],
            ["halt", "", ""],
            ["SUB:", "", ""],
            ["push", "r1", ""],
            ["add", "r1", "#10"],
            ["pop", "r2", ""],
            ["add", "r1", "r2"],
            ["ret", "", ""],
        ]);
        assert.equal(r.output, "20");
        assert.equal(s.sp, R.RAM_SIZE);
    });
    it("フラッシュ書込み無視・未使用領域は0", () => {
        const { s } = runCode([
            ["mov", "r1", "#0x1234"],
            ["store", "[0x8000]", "r1"],
            ["load", "r2", "[0x8000]"],
            ["load", "r3", "[0x4000]"],
            ["halt", "", ""],
        ]);
        assert.notEqual(s.regs[2], 0x1234);
        assert.equal(s.regs[3], 0);
    });
    it("IOとマジックバイト 0x0807", () => {
        const { s } = runCode([
            ["mov", "r1", "#0xff"],
            ["storeb", "[0x0801]", "r1"], // DDRA=出力
            ["mov", "r1", "#0x71"],
            ["storeb", "[0x0807]", "r1"],
            ["halt", "", ""],
        ]);
        assert.equal(s.fastMode, true);
        const out = R.syncIO(s, Array(16).fill(false));
        assert.equal(out.length, 16);
    });
    it("rodata文字列のprint", () => {
        const { r } = runCode([
            ["mov", "r1", "#MSG"],
            ["LOOP:", "", ""],
            ["loadb", "r2", "[r1]"],
            ["cmp", "r2", "#0"],
            ["jz", "END", ""],
            ["printc", "r2", ""],
            ["inc", "r1", ""],
            ["jmp", "LOOP", ""],
            ["END:", "", ""],
            ["halt", "", ""],
        ], [["MSG", "str", "Hello"]]);
        assert.equal(r.output, "Hello");
    });
});

describe("16bit 例", () => {
    for (const name of ["hello", "fib", "func"]) {
        it(name + ".hf16 が動く", () => {
            const text = fs.readFileSync(
                path.join(__dirname, "..", "docs", "16bit", "example", name + ".hf16"),
                "utf8");
            const lines = text.trim().split("\n");
            const { r } = runCode(JSON.parse(lines[0]), JSON.parse(lines[1]));
            assert.ok(r.output.length > 0);
        });
    }
});
