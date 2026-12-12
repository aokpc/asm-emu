/**
 * 16bit CPU エミュレータ UI。index.html の要素を動的生成し、
 * 遅延処理・UI更新・storage はこちら、CPU実行は runner.js (AsmRunner16)。
 */
"use strict";
const R = window.AsmRunner16;
const ASSET_VERSION = "20261212-3";
const $ = (tag, cls, text) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    return el;
};
const hex = (v, n = 4) => "0x" + v.toString(16).padStart(n, "0");

// ---------------------------------------------------------------- 状態
const DEFAULT_CODE = [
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
];
const DEFAULT_RODATA = [["MSG", "str", "Hello, 16bit!"]];

function loadJSON(key, fallback) {
    try {
        const v = JSON.parse(localStorage.getItem(key));
        return v ?? fallback;
    } catch { return fallback; }
}
let codeRows = loadJSON("asm16", DEFAULT_CODE);
let rodataRows = loadJSON("rodata16", DEFAULT_RODATA);
let param = loadJSON("param16", { DT: 0 });
let cpu = R.createState({ ram: loadJSON("ram16", []) });
let assembled = null;
let ramPage = 0;
let flashAddr = R.FLASH_BASE;
let runTimer = null;

// ---------------------------------------------------------------- DOM生成
const main = $("div", "main");
document.body.append(main);

// メニュー
const menu = $("div", "menu");
const exampleSelect = $("select");
for (const [file, name] of [["hello.hf16", "hello"], ["fib.hf16", "fib"], ["func.hf16", "func"]]) {
    const opt = $("option", null, name);
    opt.value = file;
    exampleSelect.append(opt);
}
const menuButtons = {};
for (const name of ["RUN", "STEP", "RUN*", "STOP", "MCLR", "DOCS",
    "LOAD", "SAVE", "COPY", "8BIT"]) {
    menuButtons[name] = $("button", null, name);
    menu.append(menuButtons[name]);
}
menu.append(exampleSelect);
document.body.append(menu);

// パラメータ
const paramBox = $("div", "panel");
paramBox.append($("h3", null, "パラメータ"));
const paramInputs = {};
const paramTable = $("table", "param-table");
for (const [name, label] of [["DT", "実行遅延"], ["RC", "総実行数"],
    ["PC", "プログラムカウンタ"], ["SP", "スタックポインタ"],
    ["ZF", "ゼロフラグ"], ["CF", "キャリーフラグ"]]) {
    const tr = $("tr");
    tr.append($("th", null, label));
    const td = $("td");
    const input = $("input", "param");
    input.dataset.name = name;
    td.append(input);
    tr.append(td);
    paramTable.append(tr);
    paramInputs[name] = input;
}
paramBox.append(paramTable);
main.append(paramBox);

// レジスタ
const regBox = paramBox; // パラメータとレジスタは同じdivで管理（空白削減）
regBox.append($("h3", null, "レジスタ"));
const regTable = $("table", "regs");
const regInputs = [];
for (let row = 0; row < 4; row++) {
    const tr = $("tr");
    for (let col = 0; col < 4; col++) {
        const i = row * 4 + col;
        const td = $("td");
        td.append($("span", null, "r" + i + " "));
        const input = $("input", "reg");
        input.dataset.reg = i;
        td.append(input);
        tr.append(td);
        regInputs.push(input);
    }
    regTable.append(tr);
}
regBox.append(regTable);

// コード編集
const codeBox = $("div", "panel");
codeBox.append($("h3", null, "コード (フラッシュ 0x8000〜, 6バイト/命令)"));
const codeTable = $("table", "code");
const codeHead = $("tr");
for (const t of ["アドレス", "命令/ラベル", "引数1", "引数2", ""]) {
    codeHead.append($("th", null, t));
}
codeTable.append(codeHead);
const codeBody = $("tbody");
codeTable.append(codeBody);
codeBox.append(codeTable);
main.append(codeBox);
const sug = $("div", "sug down");
sug.style.display = "none";
let sugTarget = null;
for (const op of R.OPS) {
    const item = $("div", null, op);
    item.addEventListener("pointerdown", () => {
        if (!sugTarget) return;
        sugTarget.value = op;
        sugTarget.dispatchEvent(new Event("input"));
        const target = sugTarget;
        setTimeout(() => target.focus());
    });
    sug.append(item);
}
function suggest(input) {
    sugTarget = input;
    input.parentElement.append(sug);
    sug.style.display = "block";
    const i = R.OPS.findIndex((op) => op >= input.value);
    sug.scroll(0, (i === -1 ? R.OPS.length - 1 : i) * 27);
}

// rodata編集
const rodataBox = $("div", "panel");
rodataBox.append($("h3", null, "rodata (コードの直後に配置)"));
const rodataTable = $("table", "rodata");
const roHead = $("tr");
for (const t of ["ラベル", "種別", "値", "アドレス", ""]) roHead.append($("th", null, t));
rodataTable.append(roHead);
const rodataBody = $("tbody");
rodataTable.append(rodataBody);
rodataBox.append(rodataTable);
const addRodataBtn = $("button", null, "行追加");
rodataBox.append(addRodataBtn);
main.append(rodataBox);

// RAMビュー (8ページ)
const ramBox = $("div", "panel");
ramBox.append($("h3", null, "RAM 2KiB (0x0000-0x07FF)"));
const ramTabs = $("div", "tabs");
const ramTabBtns = [];
for (let p = 0; p < 8; p++) {
    const btn = $("button", null, `${p}:${hex(p * 256)}`);
    btn.addEventListener("click", () => { ramPage = p; refreshRam(); });
    ramTabs.append(btn);
    ramTabBtns.push(btn);
}
ramBox.append(ramTabs);
const ramTable = $("table", "ram");
const ramBody = $("tbody");
ramTable.append(ramBody);
ramBox.append(ramTable);
main.append(ramBox);

// フラッシュビュー
const flashBox = $("div", "panel");
flashBox.append($("h3", null, "フラッシュ 32KiB (0x8000-0xFFFF) 閲覧"));
const flashControls = $("div");
const flashAddrInput = $("input", "flash-addr");
flashAddrInput.value = hex(flashAddr);
const flashPrev = $("button", null, "◀ 256B");
const flashNext = $("button", null, "256B ▶");
const flashDisasmLabel = $("label", null, "逆アセンブル ");
const flashDisasm = $("input");
flashDisasm.type = "checkbox";
flashDisasmLabel.append(flashDisasm);
const flashRegion = $("span", "region");
flashControls.append(flashAddrInput, flashPrev, flashNext, flashDisasmLabel, flashRegion);
flashBox.append(flashControls);
const flashView = $("pre", "flash-view");
flashBox.append(flashView);
main.append(flashBox);

// IO
const ioBox = $("div", "panel");
ioBox.append($("h3", null, "I/O (0x0801-0x0807)"));
const ioInputs = { in: [], out: [] };
for (const port of ["A", "B"]) {
    const table = $("table", "io");
    const head = $("tr");
    head.append($("th", null, "P" + port));
    for (let i = 0; i < 8; i++) head.append($("th", null, String(i)));
    table.append(head);
    for (const kind of ["in", "out"]) {
        const tr = $("tr");
        tr.append($("td", null, kind.toUpperCase()));
        for (let i = 0; i < 8; i++) {
            const td = $("td");
            const cb = $("input");
            cb.type = "checkbox";
            if (kind === "out") cb.disabled = true;
            td.append(cb);
            tr.append(td);
            ioInputs[kind].push(cb);
        }
        table.append(tr);
    }
    ioBox.append(table);
}
main.append(ioBox);

// 出力・ログ
const outBox = $("div", "panel out-panel");
const outCol = $("div");
outCol.append($("h3", null, "出力"));
const outputArea = $("textarea", "output");
outputArea.rows = 6;
outCol.append(outputArea);
const logCol = $("div");
logCol.append($("h3", null, "ログ"));
const logArea = $("textarea", "log");
logArea.rows = 6;
logCol.append(logArea);
outBox.append(outCol, logCol);
main.append(outBox);

// ---------------------------------------------------------------- 編集表
/** 構文ハイライトの分類 (8bit版と同じ色分け) */
function classifyCell(value, col) {
    const v = value.trim();
    if (!v) return "";
    const labels = new Set([
        ...codeRows.map((r) => (r[0] ?? "").trim()).filter((s) => s.endsWith(":")).map((s) => s.slice(0, -1)),
        ...rodataRows.map((r) => (r[0] ?? "").trim()).filter(Boolean),
    ]);
    if (col === 0) {
        if (v.endsWith(":")) return "label";
        return R.OPS.includes(v) ? "op" : "wrong";
    }
    if (/^r(1[0-5]|[0-9])$/.test(v)) return "var";
    if (/^"."$/.test(v)) return "ascii";
    if (/^#(0x[0-9a-fA-F]+|\d+)$/.test(v)) return "int";
    if (v.startsWith("#")) return labels.has(v.slice(1)) ? "label" : "wrong";
    if (/^\[.+\]$/.test(v)) return "point";
    if (/^(0x[0-9a-fA-F]+|\d+)$/.test(v)) return "int";
    return labels.has(v) ? "label" : "wrong";
}
const JUMP_OPS = ["jmp", "jz", "jnz", "jc", "jnc", "call"];
function highlightCode() {
    for (const input of codeBody.querySelectorAll("textarea.cell")) {
        input.className = "cell " + classifyCell(input.value, Number(input.dataset.col));
    }
    // 引数長に合わせて不要な引数欄を潰す (8bit版相当: disabled化し値を消す)
    codeRows.forEach((row, i) => {
        const op = (row[0] ?? "").trim();
        let argc = null;
        if (op.endsWith(":") || R.OP_KIND.take0.includes(op)) argc = 0;
        else if (R.OP_KIND.take1r.includes(op) || R.OP_KIND.take1v.includes(op)) argc = 1;
        else if (R.OP_KIND.take2.includes(op)) argc = 2;
        if (argc === null) return; // 未知・入力途中は潰さない
        for (let c = 1; c <= 2; c++) {
            const cell = codeBody.querySelector(
                `textarea.cell[data-row="${i}"][data-col="${c}"]`);
            if (!cell) continue;
            cell.disabled = c > argc;
            if (c > argc && codeRows[i][c]) {
                codeRows[i][c] = "";
                cell.value = "";
                cell.className = "cell";
            }
        }
    });
}
/** jump系命令の行を選択したとき、移動先ラベルの行をハイライト */
function updateJumpHighlight(rowIdx) {
    for (const tr of codeBody.rows) tr.classList.remove("jump-target");
    const row = codeRows[rowIdx];
    if (!row || !JUMP_OPS.includes((row[0] ?? "").trim())) return;
    const target = (row[1] ?? "").trim();
    const idx = codeRows.findIndex((r) => (r[0] ?? "").trim() === target + ":");
    if (idx !== -1) codeBody.rows[idx]?.classList.add("jump-target");
}
function buildCodeTable() {
    codeBody.innerHTML = "";
    codeRows.forEach((row, i) => {
        const tr = $("tr");
        tr.dataset.row = i;
        tr.append($("td", "addr", ""));
        for (let c = 0; c < 3; c++) {
            const td = $("td");
            const input = $("textarea", "cell");
            input.rows = 1;
            input.value = row[c] ?? "";
            input.dataset.row = i;
            input.dataset.col = c;
            input.addEventListener("input", onCodeEdit);
            input.addEventListener("keydown", onCodeKeydown);
            input.addEventListener("focus", () => updateJumpHighlight(i));
            input.addEventListener("paste", onCodePaste);
            if (c === 0) {
                input.addEventListener("input", () => suggest(input));
                input.addEventListener("focusout", () => {
                    sugTarget = null;
                    sug.style.display = "none";
                });
            }
            td.append(input);
            tr.append(td);
        }
        codeBody.append(tr);
    });
    highlightCode();
}
function buildRodataTable() {
    rodataBody.innerHTML = "";
    rodataRows.forEach((row, i) => {
        const tr = $("tr");
        tr.dataset.row = i;
        const tdLabel = $("td");
        const labelInput = $("input", "cell");
        labelInput.value = row[0] ?? "";
        labelInput.dataset.row = i; labelInput.dataset.col = 0;
        labelInput.addEventListener("input", onRodataEdit);
        tdLabel.append(labelInput);
        const tdType = $("td");
        const typeSelect = $("select");
        for (const t of ["dw", "db", "str"]) {
            const opt = $("option", null, t);
            opt.value = t;
            typeSelect.append(opt);
        }
        typeSelect.value = row[1] || "dw";
        typeSelect.dataset.row = i; typeSelect.dataset.col = 1;
        typeSelect.addEventListener("change", onRodataEdit);
        tdType.append(typeSelect);
        const tdValue = $("td");
        const valueInput = $("input", "cell wide");
        valueInput.value = row[2] ?? "";
        valueInput.dataset.row = i; valueInput.dataset.col = 2;
        valueInput.addEventListener("input", onRodataEdit);
        tdValue.append(valueInput);
        const tdAddr = $("td", "addr", "");
        const tdDel = $("td");
        const del = $("button", "del", "×");
        del.addEventListener("click", () => {
            rodataRows.splice(i, 1);
            buildRodataTable();
            reassemble();
        });
        tdDel.append(del);
        tr.append(tdLabel, tdType, tdValue, tdAddr, tdDel);
        rodataBody.append(tr);
    });
}
function focusCodeCell(row, col) {
    codeBody.querySelector(`textarea.cell[data-row="${row}"][data-col="${col}"]`)?.focus();
}
function parseCodeText(text) {
    return text.split(/\r?\n/).filter((l) => l.trim() !== "")
        .map((l) => {
            const cols = l.split(/[\s,]+/).filter(Boolean);
            return [cols[0] ?? "", cols[1] ?? "", cols[2] ?? ""];
        });
}
function onCodeEdit(e) {
    const row = Number(e.target.dataset.row);
    const col = Number(e.target.dataset.col);
    // スマホの改行キー等で改行が入ったら行を分割する
    if (e.target.value.includes("\n")) {
        const parts = e.target.value.split("\n");
        codeRows[row][col] = parts[0];
        parts.slice(1).forEach((part, i) => {
            const newRow = ["", "", ""];
            newRow[col] = part;
            codeRows.splice(row + 1 + i, 0, newRow);
        });
        buildCodeTable();
        focusCodeCell(row + parts.length - 1, col);
        reassemble();
        return;
    }
    codeRows[row][col] = e.target.value;
    highlightCode();
    updateJumpHighlight(row);
    reassemble();
}
/** 矢印キーによる入力欄移動・Enter改行・Backspace行削除 (8bit版相当) */
function onCodeKeydown(k) {
    const input = k.target;
    const pos = Number(input.dataset.row);
    const type = Number(input.dataset.col);
    switch (k.code) {
        case "Enter":
            codeRows.splice(pos + 1, 0, ["", "", ""]);
            buildCodeTable();
            focusCodeCell(pos + 1, type);
            reassemble();
            k.preventDefault();
            break;
        case "ArrowDown":
            focusCodeCell(pos + 1, type);
            k.preventDefault();
            break;
        case "ArrowUp":
            focusCodeCell(pos - 1, type);
            k.preventDefault();
            break;
        case "ArrowRight":
        case "Space":
            if (input.selectionStart === input.value.length) {
                focusCodeCell(pos, (type + 1) % 3);
                k.preventDefault();
            }
            break;
        case "ArrowLeft":
            if (input.selectionStart === 0) {
                focusCodeCell(pos, (type + 2) % 3);
                k.preventDefault();
            }
            break;
        case "Backspace":
            if (type === 0 && input.value.length === 0 && codeRows.length !== 1) {
                codeRows.splice(pos, 1);
                buildCodeTable();
                focusCodeCell(pos - 1, 0);
                reassemble();
                k.preventDefault();
            } else if (input.value.length === 0) {
                focusCodeCell(pos, type - 1);
                k.preventDefault();
            }
            break;
    }
}
function onCodePaste(e) {
    const text = e.clipboardData.getData("text");
    if (!text.includes("\n")) return;
    e.preventDefault();
    const pos = Number(e.target.dataset.row);
    const rows = parseCodeText(text);
    if (!rows.length) return;
    codeRows[pos] = rows[0];
    rows.slice(1).forEach((r, i) => codeRows.splice(pos + 1 + i, 0, r));
    buildCodeTable();
    focusCodeCell(pos + rows.length, 0);
    reassemble();
}
function onRodataEdit(e) {
    rodataRows[Number(e.target.dataset.row)][Number(e.target.dataset.col)] = e.target.value;
    highlightCode();
    reassemble();
}
addRodataBtn.addEventListener("click", () => {
    rodataRows.push(["", "dw", ""]);
    buildRodataTable();
    reassemble();
});

// ---------------------------------------------------------------- アセンブル・表示
function reassemble() {
    assembled = R.assemble(codeRows, rodataRows);
    cpu.flash = assembled.flash;
    localStorage.setItem("asm16", JSON.stringify(codeRows));
    localStorage.setItem("rodata16", JSON.stringify(rodataRows));
    // アドレス列とエラー表示
    const errRows = new Set(assembled.errors.map((e) => e.row));
    [...codeBody.rows].forEach((tr, i) => {
        const a = assembled.rowAddr[i];
        tr.cells[0].textContent = a === null ? "" : hex(a);
        tr.classList.toggle("error", errRows.has(i));
        tr.classList.toggle("pc", a === cpu.pc);
    });
    [...rodataBody.rows].forEach((tr, i) => {
        const label = rodataRows[i][0];
        tr.cells[3].textContent =
            label && assembled.labels[label] !== undefined
                ? hex(assembled.labels[label]) : "";
        tr.classList.toggle("error", errRows.has(-1 - i));
    });
    if (assembled.errors.length) {
        logArea.value = assembled.errors.map((e) => e.message).join("\n");
    }
    refreshFlash();
}
function refreshParams() {
    paramInputs.DT.value = param.DT;
    paramInputs.RC.value = cpu.rc;
    paramInputs.PC.value = hex(cpu.pc);
    paramInputs.SP.value = hex(cpu.sp);
    paramInputs.ZF.value = cpu.zf;
    paramInputs.CF.value = cpu.cf;
    regInputs.forEach((input, i) => { input.value = hex(cpu.regs[i]); });
    [...codeBody.rows].forEach((tr, i) => {
        tr.classList.toggle("pc", assembled && assembled.rowAddr[i] === cpu.pc);
    });
}
function refreshRam() {
    ramTabBtns.forEach((btn, p) => btn.classList.toggle("selected", p === ramPage));
    ramBody.innerHTML = "";
    const base = ramPage * 256;
    const head = $("tr");
    head.append($("th", null, ""));
    for (let c = 0; c < 16; c++) head.append($("th", null, c.toString(16)));
    head.append($("th", null, "ASCII"));
    ramBody.append(head);
    for (let r = 0; r < 16; r++) {
        const tr = $("tr");
        tr.append($("th", null, hex(base + r * 16)));
        let ascii = "";
        for (let c = 0; c < 16; c++) {
            const addr = base + r * 16 + c;
            const td = $("td");
            const input = $("input", "byte");
            input.value = cpu.ram[addr].toString(16).padStart(2, "0");
            input.dataset.addr = addr;
            if (addr === cpu.sp) td.classList.add("sp");
            input.addEventListener("change", (e) => {
                const v = parseInt(e.target.value, 16);
                if (!Number.isNaN(v)) cpu.ram[addr] = v & 0xff;
                saveRam();
                refreshRam();
            });
            td.append(input);
            tr.append(td);
            const b = cpu.ram[addr];
            ascii += b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : ".";
        }
        tr.append($("td", "ascii", ascii));
        ramBody.append(tr);
    }
}
function refreshFlash() {
    if (!assembled) return;
    flashAddrInput.value = hex(flashAddr);
    const region = flashAddr < assembled.codeEnd ? "コード"
        : flashAddr < assembled.rodataEnd ? "rodata" : "空き";
    flashRegion.textContent =
        ` ${region} (code 〜${hex(assembled.codeEnd)}, rodata ${hex(assembled.rodataStart)}〜${hex(assembled.rodataEnd)})`;
    const lines = [];
    if (flashDisasm.checked) {
        for (let a = flashAddr; a < flashAddr + 6 * 32 && a < 0x10000; a += 6) {
            const d = R.disassemble(cpu.flash, a);
            if (!d) break;
            const mark = a === cpu.pc ? "▶" : " ";
            lines.push(`${mark}${hex(a)}: ${d.words.map((w) => w.toString(16).padStart(4, "0")).join(" ")}  ${d.text}`);
        }
    } else {
        for (let r = 0; r < 16; r++) {
            const a = flashAddr + r * 16;
            if (a >= 0x10000) break;
            const bytes = [];
            let ascii = "";
            for (let c = 0; c < 16; c++) {
                const b = R.readByte(cpu, a + c);
                bytes.push(b.toString(16).padStart(2, "0"));
                ascii += b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : ".";
            }
            lines.push(`${hex(a)}: ${bytes.join(" ")}  ${ascii}`);
        }
    }
    flashView.textContent = lines.join("\n");
}
function refreshIO() {
    const inputs = ioInputs.in.map((cb) => cb.checked);
    const outputs = R.syncIO(cpu, inputs);
    ioInputs.out.forEach((cb, i) => { cb.checked = outputs[i]; });
}
function refreshUI() {
    refreshParams();
    refreshRam();
    refreshFlash();
    refreshIO();
}
function saveRam() {
    localStorage.setItem("ram16", JSON.stringify([...cpu.ram]));
}

// ---------------------------------------------------------------- 実行制御
function appendResult(output, logs) {
    if (output) outputArea.value += output;
    if (logs && logs.length) logArea.value += logs.join("\n") + "\n";
}
function doStep() {
    refreshIO();
    const r = R.step(cpu);
    appendResult(r.output, r.logs);
    refreshUI();
    saveRam();
    return r;
}
function stopRun() {
    if (runTimer !== null) {
        clearTimeout(runTimer);
        runTimer = null;
    }
}
function runTick() {
    runTimer = null;
    if (cpu.fastMode) {
        // マジックバイト無遅延セグメント
        let output = "";
        const logs = [];
        for (let i = 0; i < 1_000_000; i++) {
            refreshIO();
            const r = R.step(cpu);
            output += r.output;
            logs.push(...r.logs);
            if (r.done || !cpu.fastMode) break;
        }
        appendResult(output, logs.slice(-80));
        refreshUI();
        saveRam();
        if (!cpu.halted) runTimer = setTimeout(runTick, param.DT);
        return;
    }
    const r = doStep();
    if (!r.done) runTimer = setTimeout(runTick, param.DT);
}
menuButtons.RUN.addEventListener("click", () => {
    stopRun();
    if (cpu.halted) return; // haltで停止中はMCLRまで再開しない
    runTick();
});
menuButtons.STEP.addEventListener("click", () => { stopRun(); doStep(); });
menuButtons["RUN*"].addEventListener("click", () => {
    stopRun();
    if (cpu.halted) return; // haltで停止中はMCLRまで再開しない
    refreshIO();
    const r = R.run(cpu);
    appendResult(r.output, r.logs);
    refreshUI();
    saveRam();
});
menuButtons.STOP.addEventListener("click", stopRun);
// MCLR: RAMクリア + CPU初期化 (旧RESETの機能を統合)
menuButtons.MCLR.addEventListener("click", () => {
    stopRun();
    cpu.ram.fill(0);
    cpu.regs.fill(0);
    cpu.sp = R.RAM_SIZE;
    cpu.pc = R.FLASH_BASE;
    cpu.zf = 0; cpu.cf = 0; cpu.rc = 0;
    cpu.halted = false;
    cpu.fastMode = false;
    cpu.io.fill(0);
    saveRam();
    refreshUI();
});
menuButtons.DOCS.addEventListener("click", () => {
    window.open("./docs.html?v=" + ASSET_VERSION, "_blank");
});
menuButtons["8BIT"].addEventListener("click", () => {
    window.open("../?v=" + ASSET_VERSION, "_blank");
});

// パラメータ・レジスタ編集
paramInputs.DT.addEventListener("change", (e) => {
    param.DT = Math.max(0, Number(e.target.value) || 0);
    localStorage.setItem("param16", JSON.stringify(param));
    refreshParams();
});
for (const name of ["PC", "SP"]) {
    paramInputs[name].addEventListener("change", (e) => {
        const v = parseInt(e.target.value, 16);
        if (!Number.isNaN(v)) cpu[name.toLowerCase()] = v & 0xffff;
        refreshUI();
    });
}
regInputs.forEach((input, i) => {
    input.addEventListener("change", (e) => {
        const v = parseInt(e.target.value, 16);
        if (!Number.isNaN(v)) cpu.regs[i] = v & 0xffff;
        refreshParams();
    });
});
ioInputs.in.forEach((cb) => cb.addEventListener("change", refreshIO));

// フラッシュビュー操作
flashAddrInput.addEventListener("change", (e) => {
    const v = parseInt(e.target.value, 16);
    if (!Number.isNaN(v)) {
        flashAddr = Math.min(0xff00, Math.max(R.FLASH_BASE, v & 0xfff0));
    }
    refreshFlash();
});
flashPrev.addEventListener("click", () => {
    flashAddr = Math.max(R.FLASH_BASE, flashAddr - 256);
    refreshFlash();
});
flashNext.addEventListener("click", () => {
    flashAddr = Math.min(0xff00, flashAddr + 256);
    refreshFlash();
});
flashDisasm.addEventListener("change", refreshFlash);

// ---------------------------------------------------------------- LOAD/SAVE/例
function serialize() {
    return [codeRows, rodataRows, [...cpu.ram], param]
        .map((x) => JSON.stringify(x)).join("\n");
}
function deserialize(text) {
    const lines = text.trim().split("\n");
    codeRows = JSON.parse(lines[0]);
    rodataRows = JSON.parse(lines[1] || "[]");
    cpu.ram.fill(0);
    cpu.ram.set((JSON.parse(lines[2] || "[]")).slice(0, R.RAM_SIZE));
    param = JSON.parse(lines[3] || '{"DT":0}');
    buildCodeTable();
    buildRodataTable();
    reassemble();
    refreshUI();
    saveRam();
}
menuButtons.SAVE.addEventListener("click", () => {
    const blob = new Blob([serialize()], { type: "text/plain" });
    const a = $("a");
    a.href = URL.createObjectURL(blob);
    a.download = "program.hf16";
    a.click();
    URL.revokeObjectURL(a.href);
});
menuButtons.LOAD.addEventListener("click", () => {
    const input = $("input");
    input.type = "file";
    input.accept = ".hf16";
    input.addEventListener("change", async () => {
        if (input.files[0]) deserialize(await input.files[0].text());
    });
    input.click();
});
menuButtons.COPY.addEventListener("click", async () => {
    const text = codeRows.map((r) => r.join(",")).join("\n");
    try { await navigator.clipboard.writeText(text); } catch { /* 無視 */ }
});
exampleSelect.addEventListener("change", async () => {
    const res = await fetch(`./example/${exampleSelect.value}?v=${ASSET_VERSION}`);
    if (res.ok) deserialize(await res.text());
});

// 外部 (game等) から操作できるAPI
window.AsmEmu16 = {
    cpu,
    getAsm: () => codeRows,
    getRodata: () => rodataRows,
    reset(memory = {}, ui = true) {
        stopRun();
        cpu.regs.fill(0);
        cpu.ram.fill(0);
        cpu.io.fill(0);
        for (const [addr, v] of Object.entries(memory)) {
            R.writeByte(cpu, Number(addr), v);
        }
        cpu.sp = R.RAM_SIZE;
        cpu.pc = R.FLASH_BASE;
        cpu.zf = 0; cpu.cf = 0; cpu.rc = 0;
        cpu.halted = false;
        cpu.fastMode = cpu.io[R.IO_ADDR.MAGIC - R.IO_BASE] === R.MAGIC_FAST;
        if (ui) refreshUI();
    },
    runSync(maxRc = 100_000, ui = true) {
        stopRun();
        refreshIO();
        const r = R.run(cpu, { maxRc });
        if (ui) { appendResult(r.output, r.logs); refreshUI(); }
        return r;
    },
    refreshUI,
    stopRun,
};

main.append(ramBox, paramBox, codeBox, rodataBox, flashBox, ioBox, outBox);

// ---------------------------------------------------------------- ウィンドウ化
// 各要素をドラッグ移動可能なポップアップウィンドウ風に表示し、
// 左端のボタンで各ウィンドウを最上位に表示する。
const WINDOWS = [
    ["RAM", ramBox, 48, 10],
    ["パラメータ", paramBox, 740, 10],
    ["コード", codeBox, 1160, 10],
    ["rodata", rodataBox, 48, 470],
    ["フラッシュ", flashBox, 520, 470],
    ["I/O", ioBox, 1140, 470],
    ["出力", outBox, 48, 620],
];
let topZ = 10;
const dock = $("div", "dock");
for (const [name, box, x, y] of WINDOWS) {
    box.classList.add("window");
    box.style.left = x + "px";
    box.style.top = y + "px";
    box.style.zIndex = ++topZ;
    const bringToFront = () => { box.style.zIndex = ++topZ; };
    box.addEventListener("pointerdown", bringToFront);
    // 見出し (h3) をドラッグハンドルにする
    for (const handle of box.querySelectorAll("h3")) {
        handle.classList.add("titlebar");
        handle.addEventListener("pointerdown", (e) => {
            const dx = e.clientX - box.offsetLeft;
            const dy = e.clientY - box.offsetTop;
            const move = (ev) => {
                box.style.left = Math.max(40, ev.clientX - dx) + "px";
                box.style.top = Math.max(0, ev.clientY - dy) + "px";
            };
            const up = () => {
                document.removeEventListener("pointermove", move);
                document.removeEventListener("pointerup", up);
            };
            document.addEventListener("pointermove", move);
            document.addEventListener("pointerup", up);
            e.preventDefault();
        });
    }
    const btn = $("button", null, name);
    btn.addEventListener("click", bringToFront);
    dock.append(btn);
}
document.body.append(dock);

// ---------------------------------------------------------------- 初期表示
buildCodeTable();
buildRodataTable();
reassemble();
refreshUI();
