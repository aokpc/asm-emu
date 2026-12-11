#!/usr/bin/env python3
"""docs.md から docs.html を生成する (見出し・表・リスト・コード等のサブセット)。"""
import html
import pathlib
import re

HERE = pathlib.Path(__file__).parent


def inline(text):
    text = html.escape(text)
    text = re.sub(r"`([^`]+)`", r"<code>\1</code>", text)
    text = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", text)
    return text


def convert(md):
    out, lines, i = [], md.splitlines(), 0
    while i < len(lines):
        line = lines[i]
        if line.startswith("|") and i + 1 < len(lines) and re.match(r"^\|[\s:|-]+\|$", lines[i + 1]):
            head = [c.strip() for c in line.strip("|").split("|")]
            out.append("<table><tr>" + "".join(f"<th>{inline(c)}</th>" for c in head) + "</tr>")
            i += 2
            while i < len(lines) and lines[i].startswith("|"):
                cells = [c.strip() for c in lines[i].strip("|").split("|")]
                out.append("<tr>" + "".join(f"<td>{inline(c)}</td>" for c in cells) + "</tr>")
                i += 1
            out.append("</table>")
        elif m := re.match(r"^(#{1,3}) (.*)$", line):
            level = len(m.group(1))
            out.append(f"<h{level}>{inline(m.group(2))}</h{level}>")
            i += 1
        elif line.startswith("- "):
            out.append("<ul>")
            while i < len(lines) and lines[i].startswith("- "):
                out.append(f"<li>{inline(lines[i][2:])}</li>")
                i += 1
            out.append("</ul>")
        elif line.strip() == "":
            i += 1
        else:
            out.append(f"<p>{inline(line)}</p>")
            i += 1
    return "\n".join(out)


def main():
    md = (HERE / "docs.md").read_text()
    body = convert(md)
    page = f"""<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>16bit CPU 解説</title>
<style>
body {{ font-family: sans-serif; margin: 20px auto; max-width: 800px; padding: 0 16px; line-height: 1.6; }}
table {{ border-collapse: collapse; margin: 10px 0; }}
th, td {{ border: 1px solid #ddd; padding: 4px 10px; text-align: left; }}
tr:nth-child(even) {{ background-color: #f5f5f5; }}
code {{ background-color: #f0f0f0; padding: 0 4px; font-family: monospace; }}
h1 {{ border-bottom: 2px solid #ffb300; }}
h2 {{ border-bottom: 1px solid #ddd; }}
</style>
</head>
<body>
{body}
</body>
</html>
"""
    (HERE / "docs.html").write_text(page)
    print("docs.html generated")


if __name__ == "__main__":
    main()
