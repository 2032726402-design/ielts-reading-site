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


def node_text(el):
    """把段落节点转纯文本：<br> 变空格，span 内联括注保留原样。"""
    for br in el.find_all("br"):
        br.replace_with(" ")
    return clean_text(el.get_text())


def parse_ncx(z):
    """返回 [(title, file, anchor, path_labels, level)]"""
    soup = BeautifulSoup(z.read("toc.ncx").decode("utf-8"), "xml")
    out = []

    def walk(np, path):
        for p in np.find_all("navPoint", recursive=False):
            label = p.find("navLabel").get_text(strip=True)
            src = p.find("content")["src"]
            f = src.split("#")[0]
            if not f.startswith("text/"):
                f = "text/" + f.lstrip("./")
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
    opf = z.read("content.opf").decode("utf-8")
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
            files.append(href if href.startswith("text/") else "text/" + href.lstrip("./"))
    return files


def parse_meta(z):
    opf = z.read("content.opf").decode("utf-8")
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
            t = node_text(el)
            if t:
                lvl = int(name[1])
                blocks.append({"type": "heading", "level": 3 if lvl >= 3 else 2, "text": t})
            continue
        if name == "div":
            # 只处理没有子块级元素、纯文本或纯图片的 div
            if el.find(["p", "div", "h1", "h2", "h3", "h4", "h5", "img"]):
                continue
            t = node_text(el)
            if t:
                blocks.append({"type": "para", "text": t})
            continue
        # p
        if el.find(["p", "div"]):
            continue
        imgs = el.find_all("img")
        if imgs and not node_text(el):
            for im in imgs:
                src = im.get("src") or ""
                if src:
                    blocks.append({"type": "image", "src": src.split("/")[-1]})
            continue
        t = node_text(el)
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
    return dedup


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
    img_names = [n for n in z.namelist() if n.lower().endswith((".jpeg", ".jpg", ".png")) and n.startswith("images/")]
    written = export_images(z, img_names, img_dir)

    title_map = {}
    for pair in (getattr(args, "title_map", "") or "").split(","):
        if ":" in pair:
            k, v = pair.split(":", 1)
            title_map[k.strip()] = v.strip()
    chapters = []
    used_ids = set()
    order = 0
    last_group = ""
    last_book = ""
    for f in spine:
        if f not in z.namelist():
            continue
        blocks = html_to_blocks(z.read(f).decode("utf-8"))
        if not blocks:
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
        chapters.append({
            "id": cid,
            "title": title,
            "file": f.split("/")[-1],
            "group": group,
            "bookOf": book_of,
            "blocks": blocks,
        })

    # 前置页（封面、版权、总目录等）：spine 最前 N 个短页面
    front = []
    if args.front_count > 0:
        front = chapters[: args.front_count]
        chapters = chapters[args.front_count:]

    # 封面
    cover_src = "cover.jpg"
    if "cover.jpeg" in z.namelist():
        raw = z.read("cover.jpeg")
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
        "groups": len({c["group"] for c in chapters}),
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
