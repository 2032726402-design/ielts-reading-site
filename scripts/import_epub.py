# -*- coding: utf-8 -*-
"""
import_epub.py —— 把 EPUB 书解析为站点电子书模块所需的结构化 JS 数据

用法：
    python scripts/import_epub.py --epub "<书籍.epub>" --var-name BOOK_XXX \
        --book-id xxx --asset-dir data/ebook/xxx --out data/ebook/xxx-book.js

输出：
    data/ebook/<asset-dir>/images/*.jpg    压缩后的图片
    data/ebook/<book>-book.js              window.<VAR_NAME> = {...} 与 window.<VAR_NAME>_TOC = [...]
书籍对象字段与既有 flowers-book.js 保持一致：
    id / title / author / language / publisher / translator / originalTitle /
    cover / description / base / front / chapters[]
章节：{ id, title, file, group, blocks[] }
块类型：heading(level) / para / note / divider / image(src)
"""
import argparse
import io
import json
import os
import re
import zipfile

from bs4 import BeautifulSoup

try:
    from PIL import Image
except ImportError:  # pragma: no cover
    Image = None

MAX_IMG_WIDTH = 820
JPEG_QUALITY = 72

# 出版信息 / 营销附属页关键词，命中则整页跳过
JUNK_KEYWORDS = (
    "图书在版编目", "ISBN", "纸书购买链接", "作者简介", "责任编辑",
    "版权所有", "豆瓣小站", "扫一扫",
)


def is_junk_page(title, blocks):
    text = "".join(b.get("text", "") for b in blocks)
    if any(k in text for k in JUNK_KEYWORDS):
        return True
    if "Copyright" in text or "ALL RIGHTS RESERVED" in text:
        return True
    if title in ("未知", "Cover", "目录"):
        return True
    if text.strip().startswith("目录") and len(blocks) > 50 and not any(b["type"] == "image" for b in blocks):
        return True
    # 纯图片页（封面、插图重复页）
    if blocks and all(b["type"] == "image" for b in blocks):
        return True
    # 媒体评论页：大量以破折号署名开头
    paras = [b["text"] for b in blocks if b["type"] == "para"]
    if paras:
        quotes = sum(1 for t in paras if t.startswith("——") or t.startswith("—"))
        if quotes / len(paras) > 0.35:
            return True
        stars = sum(1 for t in paras if t.startswith("★"))
        if stars / len(paras) > 0.35:
            return True
    has_img = any(b["type"] == "image" for b in blocks)
    if not has_img and len(text) < 60 and title in ("正文", ""):
        return True
    return False


def clean_text(s):
    s = s.replace("\u00a0", " ").replace("\u3000", " ")
    s = re.sub(r"[ \t]+", " ", s)
    return s.strip()


BRACE_RE = re.compile(r"^\{\s*(.+?)\s*\}$", re.S)
NUMREF_RE = re.compile(r"^[\[［]\s*(\d+)\s*[\]］]$")
DEF_RE = re.compile(r"^[\[［]\s*(\d+)\s*[\]］]\s*")
NOTE_MARK = "\x01"
NUM_MARK = "\x02"


def inline_text(el, notes, numrefs):
    """把段落节点转纯文本，并把原书注释抽出来。

    原书有两类注释：
    1. <span>{注释正文}</span>：行内括注（多为译者/编者说明），直接抽出来存章节级 notes，
       原位写入 NOTE_MARK 占位，前端渲染成可点击的上标数字。
    2. <span class="math-super">[n]</span>：编号引用，注释正文成组排在其后的页面里，
       这里先记下编号并写入 NUM_MARK 占位，等全书扫描完再按分组回填。
    """
    for br in el.find_all("br"):
        br.replace_with(" ")
    for sp in reversed(el.find_all("span")):
        if sp.parent is None:
            continue
        t = sp.get_text()
        m = BRACE_RE.match(t.strip())
        if m:
            notes.append(clean_text(m.group(1)))
            sp.replace_with("%s%d%s" % (NOTE_MARK, len(notes) - 1, NOTE_MARK))
            continue
        if "math-super" in (sp.get("class") or []):
            mm = NUMREF_RE.match(t.strip())
            if mm:
                numrefs.append(int(mm.group(1)))
                sp.replace_with("%s%d%s" % (NUM_MARK, len(numrefs) - 1, NUM_MARK))
    return clean_text(el.get_text())


def extract_defs(blocks):
    """从注释页提取 {编号: 注释正文}，段首形如 [1] xxx。"""
    defs = {}
    for b in blocks:
        if b["type"] != "para":
            continue
        text = b["text"]
        m = DEF_RE.match(text)
        if m and len(text) - m.end() >= 4:
            defs[int(m.group(1))] = text[m.end():]
    return defs


def finalize_blocks(blocks, notes, numrefs, defs):
    """把注释标记换成章节级 notes 下标，生成 block.ns（注释插入点）。

    处理三类来源：
    1. NOTE_MARK 占位：<span>{...}</span> 行内括注，正文已抽出。
    2. NUM_MARK 占位：<span class="math-super">[n]</span> 编号引用。
    3. 纯文本 [n]：部分正文把引用编号直接写成文本，按同页组的注释表回填，
       段首的 [n] 是注释表条目本身，保持原样。
    """
    out_notes = []
    mark_pat = re.compile("\x01(\\d+)\x01|\x02(\\d+)\x02")
    bracket_pat = re.compile(r"[\[［]\s*(\d{1,3})\s*[\]］]")
    final = []
    for b in blocks:
        if "text" not in b:
            final.append(b)
            continue
        text = b["text"]
        tokens = []
        for m in mark_pat.finditer(text):
            tokens.append((m.start(), m.end(), "m", m))
        for m in bracket_pat.finditer(text):
            tokens.append((m.start(), m.end(), "b", m))
        tokens.sort(key=lambda t: (t[0], t[1]))
        buf = []
        ns = []
        pos = 0
        last = 0
        for start, stop, kind, m in tokens:
            if start < last:
                continue
            if kind == "m":
                nt = None
                if m.group(1) is not None:
                    nt = notes[int(m.group(1))]
                else:
                    num = numrefs[int(m.group(2))]
                    nt = (defs or {}).get(num)
                    if nt is None:
                        chunk = text[last:start]
                        buf.append(chunk)
                        pos += len(chunk)
                        plain = "[%d]" % num
                        buf.append(plain)
                        pos += len(plain)
                        last = stop
                        continue
                chunk = text[last:start]
                buf.append(chunk)
                pos += len(chunk)
                ns.append([pos, len(out_notes)])
                out_notes.append(nt)
                last = stop
                continue
            # 纯文本 [n]：段首那一条是注释表条目，保留原样
            chunk = text[last:start]
            if pos + len(chunk) == 0:
                continue
            nt = (defs or {}).get(int(m.group(1)))
            if nt is None:
                continue
            buf.append(chunk)
            pos += len(chunk)
            ns.append([pos, len(out_notes)])
            out_notes.append(nt)
            last = stop
        buf.append(text[last:])
        nb = {"type": b["type"], "text": "".join(buf)}
        if "level" in b:
            nb["level"] = b["level"]
        if "src" in b:
            nb["src"] = b["src"]
        if ns:
            nb["ns"] = ns
        final.append(nb)
    return final, out_notes


def parse_ncx(z):
    """返回 [(title, file, anchor, path_labels, level)]"""
    ncx_name = find_member(z, ".ncx")
    ncx_base = ncx_name.rsplit("/", 1)[0] if "/" in ncx_name else ""
    names = set(z.namelist())
    soup = BeautifulSoup(z.read(ncx_name).decode("utf-8"), "xml")
    out = []

    def walk(np, path):
        for p in np.find_all("navPoint", recursive=False):
            label = p.find("navLabel").get_text(strip=True)
            src = p.find("content")["src"]
            f = resolve_href(ncx_base, src, names)
            out.append({
                "title": label,
                "file": f,
                "path": path + [label],
                "level": len(path),
            })
            walk(p, path + [label])
    walk(soup.navMap, [])
    return out


def parse_spine(z):
    opf_name = find_member(z, ".opf")
    opf_base = opf_name.rsplit("/", 1)[0] if "/" in opf_name else ""
    names = set(z.namelist())
    opf = z.read(opf_name).decode("utf-8")
    manifest = {}
    for m in re.finditer(r"<item\b[^>]*>", opf):
        tag = m.group(0)
        idm = re.search(r'\bid="([^"]+)"', tag)
        href = re.search(r'\bhref="([^"]+)"', tag)
        if idm and href:
            manifest[idm.group(1)] = href.group(1)
    spine = re.findall(r'<itemref\b[^>]*idref="([^"]+)"', opf)
    files = []
    for s in spine:
        href = manifest.get(s)
        if href and href.lower().endswith((".html", ".xhtml")):
            files.append(resolve_href(opf_base, href, names))
    return files


def parse_meta(z):
    opf = z.read(find_member(z, ".opf")).decode("utf-8")
    meta = {}

    def grab(tag):
        m = re.search(r"<dc:%s[^>]*>(.*?)</dc:%s>" % (tag, tag), opf, re.S)
        if not m:
            return ""
        v = m.group(1)
        v = re.sub(r"<[^>]+>", " ", v)
        return clean_text(BeautifulSoup(v, "html.parser").get_text(" "))

    meta["title"] = grab("title")
    meta["creators"] = [clean_text(x) for x in re.findall(r"<dc:creator[^>]*>(.*?)</dc:creator>", opf, re.S)]
    desc = grab("description")
    meta["description"] = re.sub(r"\s+", " ", desc)[:300]
    meta["date"] = grab("date")
    pub = re.findall(r"<dc:publisher[^>]*>(.*?)</dc:publisher>", opf, re.S)
    meta["publisher"] = clean_text(pub[0]) if pub else ""
    meta["language"] = grab("language") or "zh"
    return meta


def html_to_blocks(html):
    soup = BeautifulSoup(html, "html.parser")
    body = soup.find("body") or soup
    blocks = []
    notes = []
    numrefs = []
    for el in body.find_all(["h1", "h2", "h3", "h4", "h5", "p", "div", "img"], recursive=True):
        name = el.name
        if name == "img":
            if el.find_parent(["div", "p"]) and el.find_parent(["div", "p"]).name == "div":
                pass
            src = el.get("src") or ""
            if src:
                blocks.append({"type": "image", "src": src.split("/")[-1]})
            continue
        if name in ("h1", "h2", "h3", "h4", "h5"):
            t = inline_text(el, notes, numrefs)
            if t:
                lvl = int(name[1])
                blocks.append({"type": "heading", "level": 3 if lvl >= 3 else 2, "text": t})
            continue
        if name == "div":
            # 只处理没有子块级元素、纯文本或纯图片的 div
            if el.find(["p", "div", "h1", "h2", "h3", "h4", "h5", "img"]):
                continue
            t = inline_text(el, notes, numrefs)
            if t:
                blocks.append({"type": "para", "text": t})
            continue
        # p
        if el.find(["p", "div"]):
            continue
        imgs = el.find_all("img")
        if imgs and not el.get_text().strip():
            for im in imgs:
                src = im.get("src") or ""
                if src:
                    blocks.append({"type": "image", "src": src.split("/")[-1]})
            continue
        t = inline_text(el, notes, numrefs)
        if not t:
            continue
        if len(t) <= 3 and re.fullmatch(r"[·＊*—\-—\s]+", t):
            blocks.append({"type": "divider"})
        else:
            blocks.append({"type": "para", "text": t})
    # 相邻重复图片去重（EPUB 中 div/p 嵌套常见）
    dedup = []
    for b in blocks:
        if (b["type"] == "image" and dedup and dedup[-1].get("type") == "image"
                and dedup[-1].get("src") == b["src"]):
            continue
        dedup.append(b)
    return dedup, notes, numrefs


def export_images(z, names, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    written = {}
    for n in names:
        if not n.lower().endswith((".jpeg", ".jpg", ".png")):
            continue
        raw = z.read(n)
        fname = n.split("/")[-1]
        target = os.path.join(out_dir, fname)
        if Image is not None:
            try:
                im = Image.open(io.BytesIO(raw))
                im = im.convert("RGB")
                if im.width > MAX_IMG_WIDTH:
                    h = int(im.height * MAX_IMG_WIDTH / im.width)
                    im = im.resize((MAX_IMG_WIDTH, h), Image.LANCZOS)
                buf = io.BytesIO()
                im.save(buf, format="JPEG", quality=JPEG_QUALITY, optimize=True)
                data = buf.getvalue()
                if len(data) > len(raw) * 1.15:
                    data = raw
            except Exception:
                data = raw
        else:
            data = raw
        with open(target, "wb") as f:
            f.write(data)
        written[fname] = len(data)
    return written


def resolve_href(base, href, names):
    """Resolve an OPF/NCX href to a real member name inside the archive."""
    href = href.split("#")[0]
    cands = []
    if base:
        cands.append(base + "/" + href)
    cands.append(href)
    cands.append("text/" + href.lstrip("./"))
    cands.append("OEBPS/" + href.lstrip("./"))
    for c in cands:
        c = re.sub(r"/{2,}", "/", c)
        if c in names:
            return c
    tail = href.split("/")[-1]
    for n in names:
        if n.split("/")[-1] == tail:
            return n
    return cands[0]


def find_member(z, suffix):
    """Locate a package file by suffix, tolerating OEBPS/ style nesting."""
    for n in z.namelist():
        if n.lower().endswith(suffix):
            return n
    raise KeyError(suffix)


def read_cover_image(z):
    """Return raw bytes of the cover image declared in content.opf."""
    for opf in [n for n in z.namelist() if n.lower().endswith(".opf")]:
        base = opf.rsplit("/", 1)[0] if "/" in opf else ""
        try:
            html = z.read(opf).decode("utf-8", "ignore")
        except Exception:
            continue
        for tag in re.findall(r"<item\b[^>]*>", html):
            attrs = dict(re.findall(r'([\w:-]+)\s*=\s*"([^"]*)"', tag))
            props = attrs.get("properties", "") or ""
            if attrs.get("id") == "cover-image" or "cover-image" in props:
                href = attrs.get("href", "")
                if not href:
                    continue
                cand = (base + "/" + href) if base else href
                cand = re.sub(r"/{2,}", "/", cand)
                if cand in z.namelist():
                    return z.read(cand)
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--epub", required=True)
    ap.add_argument("--book-id", required=True)
    ap.add_argument("--var-name", required=True)
    ap.add_argument("--asset-dir", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--title", default="")
    ap.add_argument("--author", default="")
    ap.add_argument("--translator", default="")
    ap.add_argument("--publisher", default="")
    ap.add_argument("--original-title", default="")
    ap.add_argument("--description", default="")
    ap.add_argument("--front-count", type=int, default=0)
    ap.add_argument("--title-map", default="", help="partXXXX.html:标题,以逗号分隔")
    args = ap.parse_args()

    z = zipfile.ZipFile(args.epub)
    meta = parse_meta(z)
    ncx = parse_ncx(z)
    spine = parse_spine(z)

    by_file = {}
    for item in ncx:
        by_file.setdefault(item["file"], []).append(item)

    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    asset_root = os.path.join(root, args.asset_dir)
    img_dir = os.path.join(asset_root, "images")
    # images may sit next to the HTML files (Sigil layout) or inside images/; export by basename.
    img_names = [n for n in z.namelist() if n.lower().endswith((".jpeg", ".jpg", ".png"))]
    written = export_images(z, img_names, img_dir)

    title_map = {}
    for pair in (getattr(args, "title_map", "") or "").split(","):
        if ":" in pair:
            k, v = pair.split(":", 1)
            title_map[k.strip()] = v.strip()
    # 全书先按 spine 顺序解析一遍：编号注释的正文成组排在引用页之后，需要先收齐再回填
    rec = {}
    for f in spine:
        if f not in z.namelist():
            continue
        blocks, notes, numrefs = html_to_blocks(z.read(f).decode("utf-8"))
        rec[f] = {
            "blocks": blocks,
            "notes": notes,
            "numrefs": numrefs,
            "defs": extract_defs(blocks),
        }

    # 注释分组：遇到一页带注释表（段首 [n]）时，把它与此前累积的引用页归为同一组
    domain_defs = {}
    pending = []
    for f in spine:
        r = rec.get(f)
        if not r:
            continue
        if r["defs"]:
            for pf in pending + [f]:
                domain_defs[pf] = r["defs"]
            pending = []
        else:
            pending.append(f)
    for f in pending:
        domain_defs[f] = {}

    chapters = []
    used_ids = set()
    order = 0
    note_total = 0
    last_group = ""
    last_book = ""
    for f in spine:
        r = rec.get(f)
        if not r or not r["blocks"]:
            continue
        blocks, chapter_notes = finalize_blocks(
            r["blocks"], r["notes"], r["numrefs"], domain_defs.get(f) or {}
        )
        if not any(b["type"] in ("para", "image") for b in blocks):
            continue
        navs = by_file.get(f, [])
        if navs:
            deepest = max(navs, key=lambda x: x["level"])
            title = deepest["title"]
            path = deepest["path"]
            group = path[0] if len(path) == 1 else path[-2]
            book_of = path[0]
        else:
            title = ""
            for b in blocks:
                if b["type"] == "heading":
                    title = b["text"]
                    break
            title = title or "正文"
            group = last_group
            book_of = last_book
        tm = title_map.get(f) or title_map.get(os.path.basename(f))
        if tm:
            title = tm
        # 章节标题与首个 heading 重复时移除该 heading，避免页内重复
        while blocks and blocks[0]["type"] == "heading" and blocks[0]["text"] == title:
            blocks.pop(0)
        if not any(b["type"] in ("para", "image") for b in blocks):
            continue
        if is_junk_page(title, blocks):
            continue
        if group:
            last_group = group
        if book_of:
            last_book = book_of
        order += 1
        cid = "c%03d" % order
        while cid in used_ids:
            order += 1
            cid = "c%03d" % order
        used_ids.add(cid)
        chapter = {
            "id": cid,
            "title": title,
            "file": f.split("/")[-1],
            "group": group,
            "bookOf": book_of,
            "blocks": blocks,
        }
        if chapter_notes:
            chapter["notes"] = chapter_notes
            note_total += len(chapter_notes)
        chapters.append(chapter)

    # 前置页（封面、版权、总目录等）：spine 最前 N 个短页面
    front = []
    if args.front_count > 0:
        front = chapters[: args.front_count]
        chapters = chapters[args.front_count:]

    # 封面
    cover_src = "cover.jpg"
    cover_raw = z.read("cover.jpeg") if "cover.jpeg" in z.namelist() else read_cover_image(z)
    if cover_raw is not None:
        raw = cover_raw
        if Image is not None:
            im = Image.open(io.BytesIO(raw)).convert("RGB")
            if im.width > 800:
                h = int(im.height * 800 / im.width)
                im = im.resize((800, h), Image.LANCZOS)
            buf = io.BytesIO()
            im.save(buf, format="JPEG", quality=82, optimize=True)
            raw = buf.getvalue()
        with open(os.path.join(img_dir, "cover.jpg"), "wb") as fh:
            fh.write(raw)
    else:
        cover_src = ""

    book = {
        "id": args.book_id,
        "title": args.title or meta["title"],
        "author": args.author or (meta["creators"][0] if meta["creators"] else ""),
        "language": meta["language"],
        "publisher": args.publisher or meta["publisher"],
        "translator": args.translator,
        "originalTitle": args.original_title,
        "cover": cover_src,
        "base": args.asset_dir.rstrip("/") + "/images/",
        "description": args.description or meta["description"],
        "front": front,
        "chapters": chapters,
    }
    toc = [{"id": c["id"], "title": c["title"], "group": c.get("group", ""), "sections": []} for c in book["front"] + chapters]

    out_path = os.path.join(root, args.out)
    with open(out_path, "w", encoding="utf-8") as f:
        f.write("/* 电子书数据：%s */\n" % book["title"].replace("*/", ""))
        f.write("window.%s = " % args.var_name)
        json.dump(book, f, ensure_ascii=False, separators=(",", ":"))
        f.write(";\n\nwindow.%s_TOC = " % args.var_name)
        json.dump(toc, f, ensure_ascii=False, separators=(",", ":"))
        f.write(";\n")

    total_chars = sum(len(b.get("text", "")) for c in book["front"] + chapters for b in c["blocks"])
    print(json.dumps({
        "out": out_path,
        "size_mb": round(os.path.getsize(out_path) / 1e6, 2),
        "front": len(book["front"]),
        "chapters": len(chapters),
        "images_written": len(written),
        "images_mb": round(sum(written.values()) / 1e6, 2),
        "text_chars": total_chars,
        "notes": note_total,
        "groups": len({c["group"] for c in chapters}),
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
