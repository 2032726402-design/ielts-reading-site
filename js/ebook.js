/* ===== 电子书阅读模块（独立 IIFE，与 app.js 互不干扰） =====
 * 功能：书架 / 章节阅读 / 两级目录 / 多色高亮 / 书签 / 阅读进度 / 字号 / 主题
 * 数据：全部存 localStorage（单浏览器，不跨设备同步）
 * 高亮定位：章节内「块索引 + 块内字符偏移」文本锚点，不依赖 DOM 序号
 */
(function () {
  "use strict";

  /* 书架：收集所有已加载的电子书数据（每本一个全局变量） */
  var BOOKS = [];
  if (window.EBOOK_DATA) BOOKS.push(window.EBOOK_DATA);
  if (window.EBOOK_TOLKIEN) BOOKS.push(window.EBOOK_TOLKIEN);
  if (window.EBOOK_TANGQI) BOOKS.push(window.EBOOK_TANGQI);
  if (!BOOKS.length) return;

  var BOOK = null;
  /* 完整阅读序列：前置内容（扉页/版权/献词/引言等）+ 正文章节 */
  var ALL = [];
  var IMG_BASE = "data/ebook/images/";
  var LS_PREFIX = "eb_";
  /* 单页内容容量倍率：一页容纳约 8 屏内容（按段落边界分页会留白，实际约 5.5-7 屏），页内可上下滚动 */
  var PAGE_MULT = 8;

  /* 切换当前阅读的书：正文序列、图片基路径、本地存储前缀都随之切换 */
  function setActiveBook(book) {
    BOOK = book;
    ALL = (book.front || []).concat(book.chapters || []);
    IMG_BASE = book.base || "data/ebook/images/";
    LS_PREFIX = "eb_" + book.id + "_";
  }

  var $ = function (s) { return document.querySelector(s); };
  var $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };

  /* ---------- 状态 ---------- */
  var state = {
    chapterId: null,
    scrollRatio: 0,      // 当前章节滚动比例
    topBidx: 0,          // 视口顶部块索引
    fontSize: 17,
    theme: "light",      // light | sepia | dark
    tocOpen: false,
    drawerOpen: null,    // "hl" | "bm" | null
    hlMenu: null,        // 当前操作的高亮记录 id
    suppressSelect: false,
    page: 1,             // 分页模式下的当前页码（1 起）
    pageCount: 1         // 分页模式下的总页数
  };

  function lsGet(key, def) {
    try {
      var v = localStorage.getItem(LS_PREFIX + key);
      return v ? JSON.parse(v) : def;
    } catch (e) { return def; }
  }
  function lsSet(key, val) {
    try { localStorage.setItem(LS_PREFIX + key, JSON.stringify(val)); } catch (e) {}
  }
  function lsDel(key) {
    try { localStorage.removeItem(LS_PREFIX + key); } catch (e) {}
  }

  /* ---------- 章节工具 ---------- */
  function findChapter(chId) {
    for (var i = 0; i < ALL.length; i++) {
      if (ALL[i].id === chId) return ALL[i];
    }
    return null;
  }
  function chapterIndex(chId) {
    for (var i = 0; i < ALL.length; i++) {
      if (ALL[i].id === chId) return i;
    }
    return -1;
  }
  function chapterTitle(ch) {
    return (ch && ch.title) ? ch.title : "（无标题）";
  }

  /* 构建章节文本拼接 + 块区间映射（块间以单个空格分隔） */
  function buildChapterMap(chapter) {
    var map = [];
    var parts = [];
    var bidx = 0;
    for (var i = 0; i < chapter.blocks.length; i++) {
      var b = chapter.blocks[i];
      if (b.type === "para" || b.type === "note") {
        var start = parts.join(" ").length;
        parts.push(b.text);
        map.push({ bidx: bidx, start: start, end: start + b.text.length, type: b.type });
        bidx++;
      }
    }
    return { text: parts.join(" "), map: map };
  }

  /* 全书进度：按全部章节文本长度累计 */
  function totalTextLen() {
    var sum = 0;
    ALL.forEach(function (c) {
      c.blocks.forEach(function (b) {
        if (b.type === "para" || b.type === "note") sum += b.text.length + 1;
      });
    });
    return sum;
  }
  function chapterTextLen(chId) {
    var c = findChapter(chId);
    if (!c) return 0;
    var sum = 0;
    c.blocks.forEach(function (b) {
      if (b.type === "para" || b.type === "note") sum += b.text.length + 1;
    });
    return sum;
  }

  /* ---------- 高亮 / 书签 / 进度 存储 ---------- */
  function getHighlights() { return lsGet("highlights", []); }
  function setHighlights(list) { lsSet("highlights", list); }
  function getBookmarks() { return lsGet("bookmarks", []); }
  function setBookmarks(list) { lsSet("bookmarks", list); }
  function getProgress() { return lsGet("progress", null); }
  function setProgress(p) { lsSet("progress", p); }
  /* 字号/主题为全局偏好，不随书目切换 */
  function getPrefs() {
    try {
      var v = localStorage.getItem("eb_prefs");
      if (v) return JSON.parse(v);
    } catch (e) {}
    return { fontSize: 17, theme: "light" };
  }
  function setPrefs(p) {
    try { localStorage.setItem("eb_prefs", JSON.stringify(p)); } catch (e) {}
  }

  /* ---------- 渲染：书架 ---------- */
  /* 指定书的阅读进度（不依赖当前激活书） */
  function bookProgress(book) {
    var prog = null;
    try {
      var v = localStorage.getItem("eb_" + book.id + "_progress");
      prog = v ? JSON.parse(v) : null;
    } catch (e) { prog = null; }
    if (!prog || !prog.chapterId) return 0;
    var all = (book.front || []).concat(book.chapters || []);
    var total = 0, done = 0, hit = false;
    all.forEach(function (c) {
      var len = 0;
      c.blocks.forEach(function (b) { if (b.type === "para" || b.type === "note") len += b.text.length + 1; });
      total += len;
      if (hit) return;
      if (c.id === prog.chapterId) { done += (prog.ratio || 0) * len; hit = true; }
      else done += len;
    });
    return total ? Math.min(100, Math.round((done / total) * 100)) : 0;
  }

  function renderShelf() {
    var grid = $("#eb-shelf-grid");
    grid.innerHTML = "";
    BOOKS.forEach(function (book) {
      var all = (book.front || []).concat(book.chapters || []);
      var percent = bookProgress(book);
      var chars = 0;
      all.forEach(function (c) {
        c.blocks.forEach(function (b) { if (b.type === "para" || b.type === "note") chars += b.text.length; });
      });
      var coverSrc = (book.base || "data/ebook/images/") + (book.cover || "cover.jpeg");
      var metaLine = (book.translator ? "译者：" + book.translator : "") +
        (book.publisher ? (book.translator ? " · " : "") + book.publisher : "");
      var desc = book.description || "";
      var card = document.createElement("div");
      card.className = "eb-book-card";
      card.innerHTML =
        '<div class="eb-book-cover-wrap"><img src="' + coverSrc + '" alt="' + escHtml(book.title) + '" loading="lazy"></div>' +
        '<div class="eb-book-info">' +
        '<div class="eb-book-title">' + escHtml(book.title) + '</div>' +
        '<div class="eb-book-author">' + escHtml(book.author) + '</div>' +
        '<div class="eb-book-meta">' + escHtml(metaLine) + '</div>' +
        '<div class="eb-book-progress">' +
        (percent > 0 ? ('已读 ' + percent + '%<span class="eb-pbar"><i style="width:' + percent + '%"></i></span>') : '尚未开始阅读<span class="eb-pbar"><i style="width:0%"></i></span>') +
        '</div>' +
        '<div class="eb-book-meta">' + all.length + ' 节 · 约 ' + Math.max(1, Math.round(chars / 10000)) + ' 万字</div>' +
        '<div class="eb-book-meta">' + escHtml(desc.length > 60 ? desc.slice(0, 60) + "…" : desc) + '</div>' +
        '</div>';
      card.addEventListener("click", function () { openBook(book.id); });
      grid.appendChild(card);
    });
  }

  /* ---------- 打开 / 返回 ---------- */
  function openBook(bookId) {
    if (bookId) {
      for (var i = 0; i < BOOKS.length; i++) {
        if (BOOKS[i].id === bookId) { setActiveBook(BOOKS[i]); break; }
      }
    }
    state.chapterId = null;
    var prog = getProgress();
    var target = (prog && prog.chapterId && findChapter(prog.chapterId)) ? prog.chapterId : ALL[0].id;
    var ratio = (prog && prog.chapterId) ? (prog.ratio || 0) : 0;
    renderToc();
    $("#eb-shelf").classList.add("hidden");
    $("#eb-reader").classList.remove("hidden");
    loadChapter(target, ratio);
    // 恢复上次阅读到的那一页（分页模式下按页号精确定位）
    if (pageModePaged() && prog && prog.chapterId === target && prog.page && prog.page > 1) {
      setPage(prog.page, { silent: true });
      scrollCardTop();
      updateProgressBar();
    }
    // 桌面端默认打开侧边栏目录，移动端保持抽屉式
    if (window.innerWidth > 760) openToc(); else closeToc();
    // 首次进入时布局（滚动条出现、字体载入、侧栏展开）会改变可用高度，稳定后再校准一次分页
    scheduleRelayout();
    if (document.fonts && document.fonts.ready && document.fonts.ready.then) {
      document.fonts.ready.then(function () { scheduleRelayout(); }).catch(function () {});
    }
  }
  function backToShelf() {
    saveProgress();
    $("#eb-reader").classList.add("hidden");
    $("#eb-shelf").classList.remove("hidden");
    closeDrawers();
    closeToc();
    renderShelf();
  }

  /* ---------- 渲染：章节 ---------- */
  function loadChapter(chId, ratio) {
    var chapter = findChapter(chId);
    if (!chapter) return;
    state.chapterId = chId;
    state.scrollRatio = ratio || 0;
    renderChapter(chapter, ratio || 0);
    renderTocActive(chId);
    updateProgressBar();
    $("#eb-chapter-title").textContent = chapterTitle(chapter);
    showFoot("划选文字即可添加高亮；点击高亮可改色或删除。");
  }

  function escHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  /* ---------- 注释（原书行内括注 / 编号脚注） ---------- */
  /* 一块文本里既有高亮区间，也可能有若干注释插入点（block.ns = [[字符位置, 注释下标], ...]），
     统一展平成一串文本/mark/注释按钮，保证高亮与注释不互相覆盖。 */
  /* 支持"文本片段"渲染：分页把一段超长正文拆成多块时，只需传入片段起点与长度 */
  function renderBlockText(el, block, chapter, merged, off, len) {
    var full = block.text || "";
    var segStart = off || 0;
    var segEnd = (len == null) ? full.length : Math.min(full.length, segStart + len);
    if (segEnd < segStart) segEnd = segStart;
    var text = full.slice(segStart, segEnd);
    var notes = chapter.notes || [];
    var ns = block.ns || [];
    var tokens = [];
    (merged || []).forEach(function (s) {
      var a = Math.max(s.s, segStart);
      var b = Math.min(s.e, segEnd);
      if (a < b) tokens.push({ k: "hl", s: a - segStart, e: b - segStart, v: s });
    });
    ns.forEach(function (pair) {
      if (pair[0] < segStart || pair[0] >= segEnd) return;
      var nt = notes[pair[1]];
      if (!nt) return;
      tokens.push({ k: "nt", s: pair[0] - segStart, e: pair[0] - segStart, v: { text: nt, no: pair[1] + 1 } });
    });
    tokens.sort(function (a, b) {
      if (a.s !== b.s) return a.s - b.s;
      if (a.k !== b.k) return a.k === "nt" ? -1 : 1;
      return a.e - b.e;
    });
    var pos = 0;
    tokens.forEach(function (t) {
      if (t.s < pos) return;
      if (t.s > pos) el.appendChild(document.createTextNode(text.slice(pos, t.s)));
      if (t.k === "hl") {
        var mk = document.createElement("mark");
        mk.className = "eb-hl eb-hl-" + t.v.color;
        mk.setAttribute("data-hlid", t.v.id);
        mk.textContent = text.slice(t.s, t.e);
        el.appendChild(mk);
        pos = t.e;
      } else {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "eb-note-ref";
        btn.setAttribute("data-note", t.v.text);
        btn.title = "点击查看注释";
        btn.setAttribute("aria-label", "查看注释");
        btn.textContent = String(t.v.no);
        el.appendChild(btn);
        pos = t.s;
      }
    });
    if (pos < text.length) el.appendChild(document.createTextNode(text.slice(pos)));
  }

  function ensureNotePop() {
    if (document.getElementById("eb-note-pop")) return;
    var pop = document.createElement("div");
    pop.id = "eb-note-pop";
    pop.className = "eb-note-pop hidden";
    document.body.appendChild(pop);
  }

  function hideNotePop() {
    var pop = document.getElementById("eb-note-pop");
    if (!pop) return;
    pop.classList.add("hidden");
    pop.innerHTML = "";
  }

  /* 注释浮层：在注释编号附近就位展示，超出视口时自动收边 */
  function showNotePop(ref) {
    var pop = document.getElementById("eb-note-pop");
    if (!pop) { ensureNotePop(); pop = document.getElementById("eb-note-pop"); }
    var txt = ref.getAttribute("data-note") || "";
    pop.innerHTML = "";
    var head = document.createElement("div");
    head.className = "eb-note-pop-head";
    var label = document.createElement("span");
    label.textContent = "注释";
    var close = document.createElement("button");
    close.type = "button";
    close.className = "eb-note-pop-x";
    close.textContent = "×";
    head.appendChild(label);
    head.appendChild(close);
    var body = document.createElement("div");
    body.className = "eb-note-pop-body";
    body.textContent = txt;
    pop.appendChild(head);
    pop.appendChild(body);
    pop.classList.remove("hidden");
    close.addEventListener("click", function (e) {
      e.stopPropagation();
      hideNotePop();
    });
    var r = ref.getBoundingClientRect();
    var pw = pop.offsetWidth;
    var ph = pop.offsetHeight;
    var vw = document.documentElement.clientWidth;
    var vh = document.documentElement.clientHeight;
    var left = r.left + r.width / 2 - pw / 2 + window.scrollX;
    left = Math.max(12 + window.scrollX, Math.min(left, vw - pw - 12 + window.scrollX));
    var top = r.bottom + 8 + window.scrollY;
    if (r.bottom + ph + 16 > vh) {
      top = r.top - ph - 8 + window.scrollY;
      if (top < window.scrollY + 8) top = window.scrollY + 8;
    }
    pop.style.left = left + "px";
    pop.style.top = top + "px";
  }

  /* 渲染章节正文：应用高亮 + 书签标记 */
  /* 把某块（bidx）命中的高亮区间展平、排序并去重叠，供 renderBlockText 渲染 */
  function blockSegsFor(highlights, bidx) {
    var blockSegs = [];
    (highlights || []).forEach(function (h) {
      (h.segs || []).forEach(function (seg) {
        if (seg.bidx === bidx && seg.start < seg.end) {
          blockSegs.push({ id: h.id, color: h.color, s: seg.start, e: seg.end });
        }
      });
    });
    blockSegs.sort(function (a, b2) { return a.s - b2.s || a.e - b2.e; });
    // 合并重叠（重叠部分取前一条完整覆盖，后一条跳过）
    var merged = [];
    blockSegs.forEach(function (s) {
      var last = merged[merged.length - 1];
      if (last && s.s < last.e) return;
      merged.push(s);
    });
    return merged;
  }

  /* 创建一段正文元素；off/len 用于渲染同一段的某个片段（分页拆段） */
  function makeTextEl(b, bidx, chapter, highlights, bm, off, len, extraCls) {
    var el = document.createElement(b.type === "note" ? "div" : "p");
    el.className = (b.type === "note" ? "eb-note" : "eb-para") + (extraCls ? " " + extraCls : "");
    el.setAttribute("data-bidx", String(bidx));
    el.setAttribute("data-text", b.text);
    if (off) el.setAttribute("data-seg-start", String(off));
    if (len != null) el.setAttribute("data-seg-len", String(len));
    if (bm) el.classList.add("eb-has-bookmark");
    renderBlockText(el, b, chapter, blockSegsFor(highlights, bidx), off || 0, len);
    if (bm) {
      var flag = document.createElement("span");
      flag.className = "eb-bm-flag";
      flag.title = "此处有书签：" + (bm.label || chapterTitle(chapter));
      flag.textContent = "🔖";
      el.appendChild(flag);
    }
    return el;
  }

  function renderChapter(chapter, ratio) {
    hideNotePop();
    var content = $("#eb-content");
    var highlights = getHighlights().filter(function (h) { return h.chapterId === chapter.id; });
    var bookmarks = getBookmarks().filter(function (b) { return b.chapterId === chapter.id; });
    var bmByBidx = {};
    bookmarks.forEach(function (b) { bmByBidx[b.bidx] = b; });

    var frag = document.createDocumentFragment();
    var titleEl = document.createElement("h1");
    titleEl.className = "eb-chapter-title";
    titleEl.textContent = chapterTitle(chapter);
    frag.appendChild(titleEl);

    var bidx = 0;
    chapter.blocks.forEach(function (b) {
      if (b.type === "heading") {
        var h = document.createElement("h3");
        h.className = "eb-sub-title";
        if (b.ns && b.ns.length) renderBlockText(h, b, chapter);
        else h.textContent = b.text;
        frag.appendChild(h);
        return;
      }
      if (b.type === "divider") {
        frag.appendChild(document.createElement("hr")).className = "eb-divider";
        return;
      }
      if (b.type === "image") {
        var img = document.createElement("img");
        img.className = "eb-image";
        img.src = IMG_BASE + b.src;
        img.alt = "";
        img.loading = "lazy";
        frag.appendChild(img);
        return;
      }
      if (b.type === "para" || b.type === "note") {
        frag.appendChild(makeTextEl(b, bidx, chapter, highlights, bmByBidx[bidx], 0, null, ""));
        bidx++;
        return;
      }
    });

    content.innerHTML = "";
    content.appendChild(frag);
    applyPagination(chapter, ratio || 0);
  }

  /* ---------- 正文自动分页 + 底部翻页导航 ---------- */
  var HIDE_CLS = "eb-page-off";
  var PAGED_CLS = "eb-paged";
  var SINGLE_CLS = "eb-single";

  function contentEl() { return $("#eb-content"); }

  /* 是否处于"分页阅读"模式（默认分页，可在翻页条切换为滚动） */
  function pageModePaged() {
    var p = getPrefs() || {};
    return p.pageMode !== "scroll";
  }

  /* 一页卡片可用高度：视口高度扣除吸顶阅读栏、翻页条、页脚等固定占位 */
  function pageHeight() {
    var bar = $(".eb-reader-bar");
    var foot = $(".eb-reader-foot");
    var pager = $("#eb-pager");
    var barH = bar ? bar.getBoundingClientRect().height : 0;
    var barMB = bar ? (parseFloat(getComputedStyle(bar).marginBottom) || 0) : 0;
    var footH = foot ? foot.getBoundingClientRect().height : 0;
    var pagerH = (pager && !pager.classList.contains("hidden")) ? pager.getBoundingClientRect().height : 0;
    // 预留间距：卡片上沿留白 12 + 翻页条上边距 14 + 页脚上边距 16 + 余量
    var h = window.innerHeight - barH - barMB - pagerH - footH - 52;
    if (!isFinite(h) || h < 200) h = 200;
    if (h > 2200) h = 2200;
    return Math.round(h);
  }

  /* 清掉上一轮的分页标记，让所有元素参与排版测量 */
  function clearPaging(content) {
    var items = Array.prototype.slice.call(content.children);
    items.forEach(function (el) {
      el.classList.remove(HIDE_CLS);
      if (el.dataset) delete el.dataset.ebPage;
    });
    state.pageEls = null;   // 分页标记已清空，索引失效
    return items;
  }

  /* 逐项测量"占位高度"：用相邻元素 top 差，可正确吸收段落外边距折叠 */
  function measureFlow(items) {
    var hs = [];
    for (var i = 0; i < items.length; i++) {
      var r = items[i].getBoundingClientRect();
      if (i < items.length - 1) {
        var r2 = items[i + 1].getBoundingClientRect();
        hs.push(Math.max(0, r2.top - r.top));
      } else {
        var cs = getComputedStyle(items[i]);
        hs.push(r.height + (parseFloat(cs.marginBottom) || 0));
      }
    }
    return hs;
  }

  /* 贪心装箱：按顺序把元素装入不超出一页的页 */
  function groupPages(items, hs, cap) {
    var pages = [];
    var cur = [];
    var curH = 0;
    for (var i = 0; i < items.length; i++) {
      var h = hs[i];
      if (cur.length && curH + h > cap + 0.5) {
        pages.push(cur);
        cur = [];
        curH = 0;
      }
      cur.push(items[i]);
      curH += h;
    }
    if (cur.length) pages.push(cur);
    if (!pages.length) pages.push([]);
    return pages;
  }

  /* 末页均衡：末页过短（尤其空白页）时，与前一页按高度重新均分，避免出现几行的"半页"和空页 */
  function balanceTailPages(pages, items, hs, cap) {
    if (!pages || pages.length < 2) return pages;
    var hMap = {};
    for (var i = 0; i < items.length; i++) hMap[items[i].dataset.ebUid || (items[i].dataset.ebUid = "u" + i)] = hs[i];
    var hOf = function (el) { return hMap[el.dataset.ebUid] || 0; };
    var sumOf = function (arr) {
      var t = 0;
      for (var k = 0; k < arr.length; k++) t += hOf(arr[k]);
      return t;
    };
    var last = pages[pages.length - 1];
    var hLast = sumOf(last);
    if (hLast >= cap * 0.45) return pages;
    var prev = pages[pages.length - 2];
    var merged = prev.concat(last);
    var half = (sumOf(prev) + hLast) / 2;
    var a = [];
    var b = [];
    var acc = 0;
    for (var j = 0; j < merged.length; j++) {
      if (!b.length && (acc < half || !a.length)) {
        a.push(merged[j]);
        acc += hOf(merged[j]);
      } else {
        b.push(merged[j]);
      }
    }
    if (!b.length) {
      // 两页内容合起来不足一页，直接合并成一页，消除空尾页
      pages.splice(pages.length - 2, 2, a);
    } else {
      pages[pages.length - 2] = a;
      pages[pages.length - 1] = b;
    }
    return pages;
  }

  /* 在目标位置附近寻找句读/空白处断句，避免把字词硬切断 */
  function findBreakPoint(text, from, approx) {
    var punct = "。！？；…）」”』）】.!?;)]}\"' ";
    var forwardEnd = Math.min(text.length, approx + 60);
    for (var i = Math.max(from + 1, approx); i < forwardEnd; i++) {
      if (punct.indexOf(text.charAt(i)) >= 0) return i + 1;
    }
    var backStart = Math.max(from + 1, approx - 60);
    for (var j = Math.min(text.length - 1, approx); j > backStart; j--) {
      if (punct.indexOf(text.charAt(j)) >= 0) return j + 1;
    }
    return Math.min(text.length, Math.max(from + 1, approx));
  }

  /* 单个正文块比一页还高（长段/小屏）时，拆成若干片段继续参与分页 */
  function splitBlockElement(el, chapter, cap) {
    if (!el || !el.dataset || el.dataset.bidx == null) return false;
    var bidx = parseInt(el.dataset.bidx, 10);
    var textBlocks = (chapter.blocks || []).filter(function (b) {
      return b.type === "para" || b.type === "note";
    });
    var block = textBlocks[bidx];
    if (!block || !block.text) return false;
    var full = block.text;
    var start = parseInt(el.dataset.segStart || "0", 10) || 0;
    var len = el.dataset.segLen != null ? parseInt(el.dataset.segLen, 10) : (full.length - start);
    var segText = full.slice(start, start + len);
    if (segText.length < 100) return false;
    var h = el.getBoundingClientRect().height;
    var k = Math.ceil(h / Math.max(120, cap * 0.92));
    if (k < 2) k = 2;
    if (k > 16) k = 16;
    // 按字符数等比切分，断点尽量落在句读处
    var cuts = [0];
    var pos = 0;
    for (var i = 1; i < k; i++) {
      var remain = segText.length - pos;
      if (remain <= 80) break;
      var left = k - i + 1;
      var target = pos + Math.max(60, Math.ceil(remain / left));
      if (target >= segText.length - 40) break;
      var cut = findBreakPoint(segText, pos, target);
      if (cut <= pos) cut = target;
      cuts.push(cut);
      pos = cut;
    }
    cuts.push(segText.length);
    var total = cuts.length - 1;
    if (total < 2) return false;

    var highlights = getHighlights().filter(function (h2) {
      return h2.chapterId === chapter.id;
    });
    var bms = getBookmarks().filter(function (bm) {
      return bm.chapterId === chapter.id && bm.bidx === bidx;
    });
    var bm = bms.length ? bms[0] : null;
    var parent = el.parentNode;
    if (!parent) return false;
    for (var j = 0; j < total; j++) {
      var s0 = start + cuts[j];
      var s1 = start + cuts[j + 1];
      var cls = "eb-split";
      if (j === 0) cls += " eb-split-first";
      if (j === total - 1) cls += " eb-split-last";
      if (j > 0 && j < total - 1) cls += " eb-split-mid";
      parent.insertBefore(makeTextEl(block, bidx, chapter, highlights, j === 0 ? bm : null, s0, s1 - s0, cls), el);
    }
    parent.removeChild(el);
    return true;
  }

  /* 反复拆分超高块，直到没有单块超过一页容量 */
  function resolveOversized(items, chapter, cap) {
    for (var round = 0; round < 4; round++) {
      var oversized = items.filter(function (el) {
        if (!el.dataset || el.dataset.bidx == null) return false;
        var r = el.getBoundingClientRect();
        var mb = parseFloat(getComputedStyle(el).marginBottom) || 0;
        return r.height + mb > cap;
      });
      if (!oversized.length) break;
      var changed = false;
      oversized.forEach(function (el) {
        if (splitBlockElement(el, chapter, cap)) changed = true;
      });
      if (!changed) break;
      items = clearPaging(contentEl());
    }
    return items;
  }

  function pageFromRatio(ratio, total) {
    if (!total || total <= 1) return 1;
    if (!ratio || ratio <= 0) return 1;
    if (ratio >= 1) return total;
    // 比例口径为 (页码-1 + 页内滚动比例) / 总页数
    return Math.max(1, Math.min(total, Math.floor(ratio * total) + 1));
  }

  /* 当前页内的滚动完成度 0..1（页内可上下滚动阅读） */
  function pageFraction() {
    var content = contentEl();
    if (!content) return 0;
    var span = content.scrollHeight - content.clientHeight;
    if (span <= 0) return 0;
    return Math.min(1, Math.max(0, content.scrollTop / span));
  }

  function applyPageVisibility() {
    var content = contentEl();
    if (!content) return;
    var cur = state.page || 1;
    // 已建立页->元素索引时只切换新旧两页，避免每次翻页全量遍历（长章节翻页更快）
    var map = state.pageEls;
    if (map) {
      for (var k in map) {
        if (!Object.prototype.hasOwnProperty.call(map, k)) continue;
        var list = map[k];
        var hide = Number(k) !== cur;
        for (var i = 0; i < list.length; i++) list[i].classList.toggle(HIDE_CLS, hide);
      }
      return;
    }
    var items = Array.prototype.slice.call(content.children);
    items.forEach(function (el) {
      var p = parseInt(el.dataset.ebPage || "1", 10);
      el.classList.toggle(HIDE_CLS, p !== cur);
    });
  }

  /* 翻页后把正文卡片顶部对齐到吸顶栏下方 */
  function scrollCardTop() {
    var content = contentEl();
    if (!content) return;
    var bar = $(".eb-reader-bar");
    var barH = bar ? bar.getBoundingClientRect().height : 0;
    var top = content.getBoundingClientRect().top + window.scrollY;
    var target = Math.max(0, Math.round(top - barH - 12));
    if (Math.abs(window.scrollY - target) > 6) window.scrollTo(0, target);
  }

  function applyRatioScroll(content, ratio) {
    if (ratio > 0) {
      requestAnimationFrame(function () {
        var max = content.scrollHeight - window.innerHeight + 90;
        if (max > 0) window.scrollTo(0, Math.min(max, ratio * max));
      });
    } else {
      window.scrollTo(0, 0);
    }
  }

  /* 章节渲染完成后统一入口：分页模式切页，滚动模式还原阅读位置 */
  function applyPagination(chapter, ratio) {
    var content = contentEl();
    if (!content) return;
    var items = clearPaging(content);
    if (!pageModePaged()) {
      content.classList.remove(PAGED_CLS, SINGLE_CLS);
      content.style.height = "";
      content.style.removeProperty("--eb-page-h");
      state.pageCount = 1;
      state.page = 1;
      updatePager();
      applyRatioScroll(content, ratio);
      return;
    }
    content.classList.add(PAGED_CLS);
    // 翻页条先占位，pageHeight() 才能正确扣掉它的高度，避免单页高度超出视口
    var pagerBox = $("#eb-pager");
    if (pagerBox) pagerBox.classList.remove("hidden");
    var h = pageHeight();
    content.style.setProperty("--eb-page-h", h + "px");
    content.style.height = h + "px";
    var cs = getComputedStyle(content);
    var padTop = parseFloat(cs.paddingTop) || 0;
    var padBottom = parseFloat(cs.paddingBottom) || 0;
    // 一屏文本容量 = 卡片高度 - 上下内边距 - 边框（正文实际可视高度）
    var viewCap = h - padTop - padBottom - 2;
    if (viewCap < 150) viewCap = 150;
    // 单页容量放大 PAGE_MULT 倍：一页承载多屏正文，页内可上下滚动阅读
    var cap = viewCap * PAGE_MULT - 12;

    items = resolveOversized(items, chapter, cap);

    // 页内内容允许超出卡片高度（靠页内滚动阅读），因此不再做"溢出即收缩容量"的重排
    var hs = measureFlow(items);
    var pages = groupPages(items, hs, cap);
    pages = balanceTailPages(pages, items, hs, cap);
    pages.forEach(function (pageItems, pi) {
      pageItems.forEach(function (el) { el.dataset.ebPage = String(pi + 1); });
    });

    state.pageCount = pages.length || 1;
    state.page = pageFromRatio(ratio, state.pageCount);
    // 建立页 -> 元素索引，翻页时只切换必要元素
    state.pageEls = null;
    Array.prototype.forEach.call(content.children, function (el) {
      var p = parseInt(el.dataset.ebPage || "1", 10);
      if (!(p > 0)) p = 1;
      (state.pageEls || (state.pageEls = {}))[p] = (state.pageEls && state.pageEls[p]) || [];
      state.pageEls[p].push(el);
    });
    if (state.pageCount <= 1) {
      content.classList.add(SINGLE_CLS);
      content.style.height = "";
    } else {
      content.classList.remove(SINGLE_CLS);
      content.style.height = h + "px";
    }
    applyPageVisibility();
    updatePager();
    /* 重排后页码/总页数可能已变化，同步刷新底部状态栏避免与翻页条不一致 */
    if (state.chapterId) updateProgressBar();
    scrollCardTop();
    // 图片加载完成后高度会变化，需要重新分页
    Array.prototype.forEach.call(content.querySelectorAll("img"), function (img) {
      if (img.complete) return;
      img.addEventListener("load", scheduleRelayout, { once: true });
      img.addEventListener("error", scheduleRelayout, { once: true });
    });
  }

  /* 延迟重排：图片加载 / 字体载入后重新分页，尽量保持当前页码 */
  var relayoutTimer = null;
  function scheduleRelayout() {
    if (relayoutTimer) clearTimeout(relayoutTimer);
    relayoutTimer = setTimeout(function () {
      relayoutTimer = null;
      if (!state.chapterId || !pageModePaged()) return;
      if (!$("#eb-reader") || $("#eb-reader").classList.contains("hidden")) return;
      var keep = state.page || 1;
      renderChapter(findChapter(state.chapterId), getChapterRatio());
      if ((state.pageCount || 1) > 1 && state.page !== keep) {
        setPage(Math.min(keep, state.pageCount), { silent: true });
        scrollCardTop();
      }
    }, 200);
  }

  /* 当前阅读位置换算为本章比例：分页模式用页码，滚动模式用滚动比例 */
  function getChapterRatio() {
    if (pageModePaged() && state.pageCount > 1) {
      var p = (state.page || 1) - 1;
      return Math.min(1, Math.max(0, (p + pageFraction()) / state.pageCount));
    }
    return getScrollRatio();
  }

  /* 更新底部翻页条：页码、总页数、按钮文案与可用状态 */
  function updatePager() {
    var pager = $("#eb-pager");
    if (!pager) return;
    if (!state.chapterId) { pager.classList.add("hidden"); return; }
    pager.classList.remove("hidden");
    var paged = pageModePaged();
    pager.classList.toggle("eb-pager-scroll", !paged);
    var total = paged ? (state.pageCount || 1) : 1;
    var page = paged ? (state.page || 1) : 1;
    var input = $("#eb-pg-input");
    if (input) {
      input.value = String(page);
      input.max = String(total);
      input.disabled = !paged || total <= 1;
    }
    var totalEl = $("#eb-pg-total");
    if (totalEl) totalEl.textContent = String(total);
    var idx = chapterIndex(state.chapterId);
    var hasPrevChapter = idx > 0;
    var hasNextChapter = idx >= 0 && idx < ALL.length - 1;
    var prev = $("#eb-pg-prev");
    var next = $("#eb-pg-next");
    if (prev) {
      if (!paged) {
        prev.textContent = "‹ 上一章";
        prev.title = "跳到上一章";
        prev.disabled = !hasPrevChapter;
      } else {
        prev.textContent = (page <= 1 && hasPrevChapter) ? "‹ 上一章" : "‹ 上一页";
        prev.title = (page <= 1 && hasPrevChapter) ? "跳到上一章" : "上一页（←）";
        prev.disabled = page <= 1 && !hasPrevChapter;
      }
    }
    if (next) {
      if (!paged) {
        next.textContent = "下一章 ›";
        next.title = "跳到下一章";
        next.disabled = !hasNextChapter;
      } else {
        next.textContent = (page >= total && hasNextChapter) ? "下一章 ›" : "下一页 ›";
        next.title = (page >= total && hasNextChapter) ? "跳到下一章" : "下一页（→）";
        next.disabled = page >= total && !hasNextChapter;
      }
    }
    var chips = pager.querySelectorAll("[data-jump]");
    Array.prototype.forEach.call(chips, function (chip) {
      var j = chip.getAttribute("data-jump");
      if (j === "mode") {
        chip.textContent = paged ? "滚动阅读" : "分页阅读";
        chip.disabled = false;
        return;
      }
      chip.disabled = !paged;
      if (j === "last") chip.disabled = !paged || page >= total;
    });
  }

  /* 跳到指定页（页码越界自动收敛，页码范围 1..总页数） */
  function setPage(n, opts) {
    opts = opts || {};
    if (!state.chapterId) return;
    var total = state.pageCount || 1;
    var target = Math.round(Number(n));
    if (!isFinite(target)) target = 1;
    target = Math.max(1, Math.min(total, target));
    var changed = target !== state.page;
    state.page = target;
    applyPageVisibility();
    var content = contentEl();
    if (content && !opts.keepScroll) content.scrollTop = 0;
    if (!opts.silent) {
      scrollCardTop();
      updatePager();
      saveProgress();
    } else {
      updatePager();
    }
    if (changed && !opts.silent) {
      try {
        var sel = window.getSelection();
        if (sel && sel.removeAllRanges) sel.removeAllRanges();
      } catch (e) { /* 忽略选区清理失败 */ }
      hideHlMenu();
      hideNotePop();
    }
  }

  function goPrevPage() {
    var idx = chapterIndex(state.chapterId);
    if (pageModePaged()) {
      if ((state.page || 1) > 1) { setPage(state.page - 1); return; }
      if (idx > 0) {
        loadChapter(ALL[idx - 1].id, 1);
        showFoot("已回到上一章最后一页");
      } else {
        showFoot("已经是全书第一页了");
      }
      return;
    }
    /* 滚动模式：翻页按钮退化为章节导航 */
    if (idx > 0) {
      loadChapter(ALL[idx - 1].id, 0);
      scrollCardTop();
      showFoot("已进入上一章");
    } else {
      showFoot("已经是全书第一章了");
    }
  }

  function goNextPage() {
    var idx = chapterIndex(state.chapterId);
    if (pageModePaged()) {
      var total = state.pageCount || 1;
      if ((state.page || 1) < total) { setPage(state.page + 1); return; }
      if (idx >= 0 && idx < ALL.length - 1) {
        loadChapter(ALL[idx + 1].id, 0);
        showFoot("已进入下一章第一页");
      } else {
        showFoot("已经是全书最后一页了");
      }
      return;
    }
    /* 滚动模式：翻页按钮退化为章节导航 */
    if (idx >= 0 && idx < ALL.length - 1) {
      loadChapter(ALL[idx + 1].id, 0);
      scrollCardTop();
      showFoot("已进入下一章");
    } else {
      showFoot("已经是全书最后一章了");
    }
  }

  /* 分页 / 滚动两种阅读模式互切，位置尽量保持 */
  function togglePageMode() {
    var wasPaged = pageModePaged();
    var ratio = getChapterRatio();
    if (wasPaged) {
      state.pageRatioMemo = ratio;   // 记住分页模式下的本章位置比例
    } else {
      // 滚动模式切回分页：若用户未真正滚动过，沿用它离开分页时的比例，避免跳回第 1 页
      var moved = Math.abs(window.scrollY - (state.scrollAnchorY || 0)) > 8;
      if (!moved && typeof state.pageRatioMemo === "number") ratio = state.pageRatioMemo;
    }
    var p = getPrefs() || {};
    p.pageMode = wasPaged ? "scroll" : "paged";
    setPrefs(p);
    if (state.chapterId) {
      renderChapter(findChapter(state.chapterId), ratio);
      state.scrollAnchorY = window.scrollY;
      updateProgressBar();
      /* 翻页条显隐会改变可用高度，等布局稳定后再校准一次分页 */
      scheduleRelayout();
    }
    showFoot(p.pageMode === "scroll" ? "已切换为连续滚动阅读" : "已切换为分页阅读");
  }

  /* 元素所在页：用于书签 / 高亮 / 目录小节跳转时先切页 */
  function pageOfEl(el) {
    if (!el || !el.dataset) return 1;
    var p = parseInt(el.dataset.ebPage || "1", 10);
    return isFinite(p) && p > 0 ? p : 1;
  }

  function revealEl(el, block) {
    if (!el) return;
    if (pageModePaged() && (state.pageCount || 1) > 1) {
      var p = pageOfEl(el);
      if (p !== (state.page || 1)) setPage(p, { keepScroll: true });
    }
    setTimeout(function () {
      var content = contentEl();
      // 分页模式下页内可滚动：定位目标在页面卡片内部滚动，窗口保持不动
      if (pageModePaged() && content && (state.pageCount || 1) > 1) {
        var cr = content.getBoundingClientRect();
        var er = el.getBoundingClientRect();
        var delta = (block === "start")
          ? er.top - cr.top - 12
          : er.top - cr.top - Math.max(0, (content.clientHeight - er.height) / 2);
        var top = Math.max(0, Math.round(content.scrollTop + delta));
        try {
          content.scrollTo({ top: top, behavior: "smooth" });
        } catch (e) {
          content.scrollTop = top;
        }
        return;
      }
      var bar = $(".eb-reader-bar");
      var barH = bar ? bar.getBoundingClientRect().height : 0;
      var r = el.getBoundingClientRect();
      var target = (block === "start")
        ? window.scrollY + r.top - barH - 14
        : window.scrollY + r.top - Math.max(0, (window.innerHeight - barH - r.height) / 2);
      try {
        window.scrollTo({ top: Math.max(0, Math.round(target)), behavior: "smooth" });
      } catch (e) {
        window.scrollTo(0, Math.max(0, Math.round(target)));
      }
    }, 40);
  }

  function bindPager() {
    var pager = $("#eb-pager");
    if (!pager) return;
    var prev = $("#eb-pg-prev");
    var next = $("#eb-pg-next");
    if (prev) prev.addEventListener("click", goPrevPage);
    if (next) next.addEventListener("click", goNextPage);
    var input = $("#eb-pg-input");
    if (input) {
      var commit = function () {
        var v = parseInt(input.value, 10);
        if (!isFinite(v)) { updatePager(); return; }
        setPage(v);
        input.blur();
      };
      input.addEventListener("change", commit);
      input.addEventListener("focus", function () { input.select(); });
      input.addEventListener("keydown", function (e) {
        if (e.key === "Enter") { e.preventDefault(); commit(); }
        else if (e.key === "ArrowUp") { e.preventDefault(); setPage((state.page || 1) + 1); }
        else if (e.key === "ArrowDown") { e.preventDefault(); setPage((state.page || 1) - 1); }
        e.stopPropagation();
      });
    }
    Array.prototype.forEach.call(pager.querySelectorAll("[data-jump]"), function (chip) {
      chip.addEventListener("click", function () {
        var j = chip.getAttribute("data-jump");
        if (j === "mode") { togglePageMode(); return; }
        if (j === "last") { setPage(state.pageCount || 1); return; }
        if (j === "first") { setPage(1); return; }
        var n = parseInt(String(j).replace("next", ""), 10);
        if (isFinite(n)) setPage((state.page || 1) + n);
      });
    });
  }

  /* ---------- 目录 ---------- */
  function renderToc() {
    var ul = $("#eb-toc-list");
    ul.innerHTML = "";
    var openCh = lsGet("tocOpenChapters", {});
    var seenGroup = {};
    ALL.forEach(function (c) {
      /* 多部/多卷作品：同名 group 只插入一次分组标题 */
      if (c.group && !seenGroup[c.group]) {
        seenGroup[c.group] = true;
        var g = document.createElement("li");
        g.className = "eb-toc-group";
        g.textContent = c.group;
        ul.appendChild(g);
      }
      var li = document.createElement("li");
      var ch = document.createElement("div");
      ch.className = "eb-toc-chapter" + (openCh[c.id] ? " open" : "");
      ch.setAttribute("data-chid", c.id);
      var hasSections = (c.blocks || []).some(function (b) { return b.type === "heading" && b.level === 3; });
      ch.innerHTML =
        '<span class="eb-toc-cname">' + escHtml(chapterTitle(c)) + '</span>' +
        (hasSections ? '<span class="eb-toc-arrow">▶</span>' : '');
      ch.addEventListener("click", function (e) {
        if (hasSections) {
          var isOpen = ch.classList.toggle("open");
          openCh[c.id] = isOpen;
          lsSet("tocOpenChapters", openCh);
          if (!isOpen) return;
        }
        loadChapter(c.id, 0);
        closeTocMobile();
      });
      li.appendChild(ch);
      if (hasSections) {
        var sub = document.createElement("ul");
        sub.className = "eb-toc-sub";
        c.blocks.forEach(function (b) {
          if (b.type === "heading" && b.level === 3) {
            var sec = document.createElement("li");
            sec.className = "eb-toc-section";
            sec.textContent = b.text;
            sec.addEventListener("click", function () {
              loadChapter(c.id, 0);
              setTimeout(function () { scrollToHeading(b.text); }, 30);
              closeTocMobile();
            });
            sub.appendChild(sec);
          }
        });
        li.appendChild(sub);
      }
      ul.appendChild(li);
    });
  }
  function renderTocActive(chId) {
    $$(".eb-toc-chapter").forEach(function (c) {
      c.classList.toggle("active", c.dataset.chid === chId);
    });
  }
  function scrollToHeading(text) {
    var els = $$("#eb-content .eb-sub-title");
    for (var i = 0; i < els.length; i++) {
      if (els[i].textContent === text) {
        revealEl(els[i], "start");
        return;
      }
    }
  }

  /* ---------- 目录开合 ---------- */
  function openToc() {
    state.tocOpen = true;
    $("#eb-toc").classList.remove("hidden");
    // 仅移动端抽屉模式显示遮罩，桌面端侧栏不遮挡正文
    if (window.innerWidth <= 760) $("#eb-toc-mask").classList.remove("hidden");
  }
  function closeToc() {
    state.tocOpen = false;
    $("#eb-toc").classList.add("hidden");
    $("#eb-toc-mask").classList.add("hidden");
  }
  function closeTocMobile() {
    if (window.innerWidth <= 760) closeToc();
  }

  /* ---------- 抽屉（高亮 / 书签管理） ---------- */
  function openDrawer(kind) {
    closeDrawers();
    state.drawerOpen = kind;
    if (kind === "hl") {
      renderHlList();
      $("#eb-hl-drawer").classList.remove("hidden");
    } else {
      renderBmList();
      $("#eb-bm-drawer").classList.remove("hidden");
    }
    $("#eb-toc-mask").classList.remove("hidden");
    if (kind === "hl") $("#eb-highlight-btn").classList.add("active");
    else $("#eb-bookmark-btn").classList.add("active");
  }
  function closeDrawers() {
    state.drawerOpen = null;
    $("#eb-hl-drawer").classList.add("hidden");
    $("#eb-bm-drawer").classList.add("hidden");
    $("#eb-toc-mask").classList.add("hidden");
    $("#eb-highlight-btn").classList.remove("active");
    $("#eb-bookmark-btn").classList.remove("active");
  }

  function renderHlList() {
    var ul = $("#eb-hl-list");
    var hls = getHighlights().slice().sort(function (a, b) { return b.time - a.time; });
    if (!hls.length) {
      ul.innerHTML = '<li class="eb-d-empty">还没有高亮，划选正文文字即可添加。</li>';
      return;
    }
    ul.innerHTML = "";
    hls.forEach(function (h) {
      var ch = findChapter(h.chapterId);
      var li = document.createElement("li");
      li.className = "eb-d-item";
      var colorMap = { yellow: "#ffe28a", green: "#c8e6c9", blue: "#bbdefb", pink: "#f8bbd0" };
      li.innerHTML =
        '<div class="eb-d-item-head">' +
        '<span class="eb-d-chapter"><span class="eb-d-color" style="background:' + (colorMap[h.color] || "#ffe28a") + '"></span>' +
        escHtml(ch ? chapterTitle(ch) : h.chapterId) + '</span>' +
        '<button class="eb-d-del" title="删除高亮">✕</button></div>' +
        '<div class="eb-d-text">' + escHtml(h.text || (h.segs || []).map(function (s) { return s.text; }).join(" ")) + '</div>';
      li.querySelector(".eb-d-del").addEventListener("click", function (e) {
        e.stopPropagation();
        removeHighlight(h.id);
      });
      li.style.cursor = "pointer";
      li.addEventListener("click", function () {
        jumpToHighlight(h);
      });
      ul.appendChild(li);
    });
  }
  function renderBmList() {
    var ul = $("#eb-bm-list");
    var bms = getBookmarks().slice().sort(function (a, b) { return b.time - a.time; });
    if (!bms.length) {
      ul.innerHTML = '<li class="eb-d-empty">还没有书签。点击顶栏「书签」可在当前阅读位置添加书签。</li>';
      return;
    }
    ul.innerHTML = "";
    bms.forEach(function (bm) {
      var ch = findChapter(bm.chapterId);
      var li = document.createElement("li");
      li.className = "eb-d-item";
      li.innerHTML =
        '<div class="eb-d-item-head">' +
        '<span class="eb-d-chapter">' + escHtml(bm.label || (ch ? chapterTitle(ch) : "")) + ' · ' + escHtml(ch ? chapterTitle(ch) : "") + '</span>' +
        '<button class="eb-d-del" title="删除书签">✕</button></div>' +
        (bm.preview ? '<div class="eb-d-text">' + escHtml(bm.preview) + '</div>' : '');
      li.querySelector(".eb-d-del").addEventListener("click", function (e) {
        e.stopPropagation();
        removeBookmark(bm.id);
      });
      li.style.cursor = "pointer";
      li.addEventListener("click", function () {
        jumpToBookmark(bm);
      });
      ul.appendChild(li);
    });
  }

  /* ---------- 高亮：选区 -> 记录 ---------- */
  /* 归一化选区文本（换行/空白 -> 单个空格） */
  function normalizeText(s) {
    return s.replace(/\s+/g, " ");
  }

  function getAnchorOffsetInBlock(range) {
    // 通过块映射反查：取 anchor 所在块的 data-text，用 DOM 计算偏移
    var node = range.startContainer;
    var el = node.nodeType === 3 ? node.parentElement : node;
    var blockEl = el && el.closest ? el.closest("[data-bidx]") : null;
    if (!blockEl) return null;
    var bidx = parseInt(blockEl.dataset.bidx, 10);
    // 分页拆分后的片段，其内部偏移要加上片段在原块中的起点
    var segStart = parseInt(blockEl.dataset.segStart || "0", 10) || 0;
    // 计算 startContainer 在该块文本中的偏移
    var walker = document.createTreeWalker(blockEl, NodeFilter.SHOW_TEXT);
    var offset = 0;
    var n;
    while ((n = walker.nextNode())) {
      if (n === node) return { bidx: bidx, offset: segStart + offset + range.startOffset };
      offset += (n.textContent || "").length;
    }
    return { bidx: bidx, offset: segStart + offset };
  }

  /* 依据选区文本 + 锚点偏移，在章节文本拼接中定位，返回跨块记录 */
  function selectionToRecords(selText, anchor) {
    var chapter = findChapter(state.chapterId);
    if (!chapter) return null;
    var norm = normalizeText(selText);
    if (!norm) return null;
    var map = buildChapterMap(chapter);
    var text = map.text;
    var idx = text.indexOf(norm);
    if (idx < 0) return null; // 未找到（理论不应发生）
    // 若存在锚点（起始块），优先匹配离锚点最近的实例，避免重复文本定位错误
    if (anchor && anchor.bidx != null) {
      var blockStart = map.map[anchor.bidx] ? map.map[anchor.bidx].start : 0;
      var anchorPos = blockStart + (anchor.offset || 0);
      var searchFrom = Math.max(0, anchorPos - Math.floor(norm.length * 0.6));
      var near = text.indexOf(norm, searchFrom);
      if (near >= 0) idx = near;
    }
    var start = idx, end = idx + norm.length;
    var segs = [];
    for (var i = 0; i < map.map.length; i++) {
      var m = map.map[i];
      var s = Math.max(m.start, start);
      var e = Math.min(m.end, end);
      if (s < e) {
        var blockText = chapter.blocks.filter(function (b) {
          return (b.type === "para" || b.type === "note");
        })[m.bidx].text;
        segs.push({
          bidx: m.bidx,
          start: s - m.start,
          end: e - m.start,
          text: blockText.slice(s - m.start, e - m.start)
        });
      }
    }
    if (!segs.length) return null;
    return segs;
  }

  function addHighlights(segs, color) {
    var hls = getHighlights();
    var now = Date.now();
    var id = "hl" + now + Math.floor(Math.random() * 1e6);
    var rec = { id: id, chapterId: state.chapterId, color: color, time: now, segs: segs };
    // 重叠检测：与同章节同块已有记录冲突则跳过
    var overlap = false;
    segs.forEach(function (s) {
      hls.forEach(function (h) {
        if (h.chapterId !== state.chapterId) return;
        h.segs.forEach(function (hs) {
          if (hs.bidx === s.bidx && hs.start < s.end && s.start < hs.end) overlap = true;
        });
      });
    });
    if (overlap) {
      showFoot("该区域已有高亮，未重复标注。");
      return;
    }
    hls.push(rec);
    setHighlights(hls);
    reRenderCurrent();
    showFoot("已添加" + (segs.length > 1 ? "跨段" : "") + "高亮。");
  }

  function removeHighlight(id) {
    setHighlights(getHighlights().filter(function (h) { return h.id !== id; }));
    reRenderCurrent();
    renderHlList();
    showFoot("已删除高亮。");
  }

  function reRenderCurrent() {
    if (!state.chapterId) return;
    var ratio = getChapterRatio();
    var keepPage = state.page || 1;
    renderChapter(findChapter(state.chapterId), ratio);
    // 分页模式下重渲染后尽量停在原页码，避免加书签/高亮后跳页
    if (pageModePaged() && (state.pageCount || 1) > 1 && keepPage !== state.page) {
      setPage(Math.min(keepPage, state.pageCount), { silent: true });
    }
    renderHlList();
    updateProgressBar();
  }

  function jumpToHighlight(h) {
    loadChapter(h.chapterId, 0);
    var seg = (h.segs && h.segs[0]) || null;
    setTimeout(function () {
      var els = $$("#eb-content [data-bidx]");
      var blockEl = null, fallbackEl = null;
      for (var i = 0; i < els.length; i++) {
        if (!seg || parseInt(els[i].dataset.bidx, 10) !== seg.bidx) continue;
        if (!fallbackEl) fallbackEl = els[i];
        var s0 = parseInt(els[i].dataset.segStart || "0", 10) || 0;
        var s1 = els[i].dataset.segLen != null ? s0 + parseInt(els[i].dataset.segLen, 10) : Infinity;
        if (seg.start >= s0 && seg.start < s1) { blockEl = els[i]; break; }
      }
      revealEl(blockEl || fallbackEl, "center");
    }, 60);
    closeDrawers();
  }

  /* ---------- 书签 ---------- */
  function addBookmark() {
    var chapter = findChapter(state.chapterId);
    if (!chapter) return;
    var topBidx = getTopBidx();
    if (topBidx < 0) return;
    var blockEl = getBlockEl(topBidx);
    var blockText = blockEl ? (blockEl.dataset.text || "") : "";
    var segStart = blockEl ? (parseInt(blockEl.dataset.segStart || "0", 10) || 0) : 0;
    var label = prompt("书签名称（可留空，默认使用章节标题）：", "");
    if (label === null) return; // 用户取消
    label = label.trim() || chapterTitle(chapter);
    var bms = getBookmarks();
    // 同一块已有书签则提示
    var dup = bms.some(function (b) { return b.chapterId === state.chapterId && b.bidx === topBidx; });
    if (dup) { showFoot("该位置已有书签。"); return; }
    bms.push({
      id: "bm" + Date.now() + Math.floor(Math.random() * 1e6),
      chapterId: state.chapterId,
      bidx: topBidx,
      segStart: segStart,
      page: state.page || 1,
      label: label,
      chapterTitle: chapterTitle(chapter),
      preview: blockText.slice(0, 40) + (blockText.length > 40 ? "…" : ""),
      time: Date.now()
    });
    setBookmarks(bms);
    reRenderCurrent();
    renderBmList();
    showFoot("已添加书签：「" + label + "」。");
  }
  function removeBookmark(id) {
    setBookmarks(getBookmarks().filter(function (b) { return b.id !== id; }));
    reRenderCurrent();
    renderBmList();
    showFoot("已删除书签。");
  }
  function jumpToBookmark(bm) {
    loadChapter(bm.chapterId, 0);
    setTimeout(function () {
      var els = $$("#eb-content [data-bidx]");
      var el = null, fallbackEl = null;
      for (var i = 0; i < els.length; i++) {
        if (parseInt(els[i].dataset.bidx, 10) !== bm.bidx) continue;
        if (!fallbackEl) fallbackEl = els[i];
        if ((parseInt(els[i].dataset.segStart || "0", 10) || 0) === (bm.segStart || 0)) { el = els[i]; break; }
      }
      revealEl(el || fallbackEl, "start");
    }, 60);
    closeDrawers();
  }
  function getBlockEl(bidx) {
    var els = $$("#eb-content [data-bidx]");
    var first = null;
    for (var i = 0; i < els.length; i++) {
      if (parseInt(els[i].dataset.bidx, 10) !== bidx) continue;
      if (!first) first = els[i];
      // 分页模式下同块可能有多个片段，优先取当前页可见的一个
      if (!els[i].classList.contains(HIDE_CLS)) return els[i];
    }
    return first;
  }
  /* 当前阅读视口顶部所在块：跳过隐藏页元素与已滚出顶部的元素 */
  function getTopBidx() {
    var els = $$("#eb-content [data-bidx]");
    var bar = $(".eb-reader-bar");
    var boundary = (bar ? bar.getBoundingClientRect().bottom : 0) + 10;
    var best = -1, bestTop = 1e9;
    for (var i = 0; i < els.length; i++) {
      if (els[i].classList.contains(HIDE_CLS)) continue;
      var r = els[i].getBoundingClientRect();
      if (r.bottom < boundary) continue;
      if (r.top < bestTop) { bestTop = r.top; best = parseInt(els[i].dataset.bidx, 10); }
    }
    return best >= 0 ? best : 0;
  }

  /* ---------- 阅读进度 ---------- */
  function getScrollRatio() {
    var max = document.documentElement.scrollHeight - window.innerHeight;
    if (max <= 0) return 0;
    return Math.min(1, Math.max(0, window.scrollY / max));
  }
  function saveProgress() {
    if (!state.chapterId) return;
    var ratio = getChapterRatio();
    var prog = { chapterId: state.chapterId, ratio: ratio };
    if (pageModePaged() && (state.pageCount || 1) > 1) {
      prog.page = state.page;
      prog.pageCount = state.pageCount;
    }
    setProgress(prog);
    state.scrollRatio = ratio;
    updateProgressBar();
  }
  function updateProgressBar() {
    var prog = getProgress();
    var pct = 0;
    if (prog && prog.chapterId) {
      var done = 0;
      var idx = chapterIndex(prog.chapterId);
      for (var i = 0; i < idx; i++) done += chapterTextLen(ALL[i].id);
      done += (prog.ratio || 0) * chapterTextLen(prog.chapterId);
      var total = totalTextLen();
      pct = total ? Math.round((done / total) * 100) : 0;
    }
    $("#eb-progress").textContent = pct + "%";
    var idx2 = chapterIndex(state.chapterId);
    var pageInfo = (pageModePaged() && (state.pageCount || 1) > 1)
      ? "第 " + (state.page || 1) + " / " + state.pageCount + " 页 · "
      : "";
    $("#eb-foot-info").textContent = "第 " + (idx2 + 1) + " / " + ALL.length + " 节 · " + pageInfo +
      "全书 " + pct + "% · 划选文字添加高亮";
  }

  /* ---------- 字号 / 主题 ---------- */
  function applyPrefs() {
    var p = getPrefs();
    state.fontSize = p.fontSize || 17;
    state.theme = p.theme || "light";
    $("#eb-content").style.fontSize = state.fontSize + "px";
    document.body.classList.remove("eb-theme-light", "eb-theme-sepia", "eb-theme-dark");
    document.body.classList.add("eb-theme-" + state.theme);
  }
  function setFontSize(delta) {
    state.fontSize = Math.min(26, Math.max(13, state.fontSize + delta));
    var p = getPrefs();
    p.fontSize = state.fontSize;
    setPrefs(p);
    applyPrefs();
    // 字号变化会改变分页结果，重新排版以保持当前阅读位置
    if (state.chapterId && $("#eb-content")) reRenderCurrent();
    showFoot("正文字号：" + state.fontSize + "px");
  }
  function cycleTheme() {
    var order = ["light", "sepia", "dark"];
    var idx = order.indexOf(state.theme);
    state.theme = order[(idx + 1) % order.length];
    var p = getPrefs();
    p.theme = state.theme;
    setPrefs(p);
    applyPrefs();
    showFoot("主题：" + ({ light: "浅色", sepia: "护眼暖色", dark: "深色" })[state.theme]);
  }

  /* ---------- 高亮操作菜单 ---------- */
  function showHlMenu(e, hlId) {
    var menu = $("#eb-hl-menu");
    menu.innerHTML =
      '<div class="eb-hl-menu-title">高亮颜色</div>' +
      '<div class="eb-hl-colors">' +
      '<span class="eb-hl-color" style="background:#ffe28a" data-color="yellow" title="黄色"></span>' +
      '<span class="eb-hl-color" style="background:#c8e6c9" data-color="green" title="绿色"></span>' +
      '<span class="eb-hl-color" style="background:#bbdefb" data-color="blue" title="蓝色"></span>' +
      '<span class="eb-hl-color" style="background:#f8bbd0" data-color="pink" title="粉色"></span>' +
      '</div>' +
      '<button class="eb-hl-del">删除此高亮</button>';
    menu.classList.remove("hidden");
    var x = Math.min(e.clientX, window.innerWidth - 160);
    var y = Math.min(e.clientY + 8, window.innerHeight - 130);
    menu.style.left = x + "px";
    menu.style.top = y + "px";
    menu.querySelectorAll(".eb-hl-color").forEach(function (c) {
      c.addEventListener("click", function () {
        changeHighlightColor(hlId, c.dataset.color);
        hideHlMenu();
      });
    });
    menu.querySelector(".eb-hl-del").addEventListener("click", function () {
      removeHighlight(hlId);
      hideHlMenu();
    });
  }
  function hideHlMenu() {
    var menu = $("#eb-hl-menu");
    menu.classList.add("hidden");
    menu.innerHTML = "";
  }
  function changeHighlightColor(id, color) {
    var hls = getHighlights();
    var rec = null;
    hls.forEach(function (h) { if (h.id === id) rec = h; });
    if (!rec) return;
    rec.color = color;
    setHighlights(hls);
    reRenderCurrent();
    showFoot("已更改高亮颜色。");
  }

  /* ---------- 事件 ---------- */
  function bindEvents() {
    // 导航：进入电子书
    $$(".nav-btn").forEach(function (btn) {
      if (!btn.dataset.ebook) return;
      btn.addEventListener("click", function () {
        $$(".nav-btn").forEach(function (b) { b.classList.remove("active"); });
        btn.classList.add("active");
        document.body.classList.add("ebook-active");
        $("#ebook-module").classList.remove("hidden");
        renderShelf();
        renderToc();
        applyPrefs();
        if (state.chapterId) backToShelf();
        hideHlMenu();
        window.scrollTo(0, 0);
      });
    });
    // 点击原栏目按钮时退出电子书模式
    $$(".nav-btn").forEach(function (btn) {
      if (!btn.dataset.cat) return;
      btn.addEventListener("click", function () {
        document.body.classList.remove("ebook-active");
        $("#ebook-module").classList.add("hidden");
        closeDrawers();
        closeToc();
        hideHlMenu();
      });
    });

    // 书架/阅读导航
    $("#eb-back-site").addEventListener("click", function () {
      var active = $$(".nav-btn[data-cat]")[0];
      if (active) {
        $$(".nav-btn").forEach(function (b) { b.classList.remove("active"); });
        active.classList.add("active");
        active.click();
      } else {
        document.body.classList.remove("ebook-active");
        $("#ebook-module").classList.add("hidden");
      }
    });
    $("#eb-back-shelf").addEventListener("click", function () { hideNotePop(); backToShelf(); });

    // 目录
    $("#eb-toc-toggle").addEventListener("click", function () {
      if (state.tocOpen) closeToc(); else openToc();
    });
    $("#eb-toc-close").addEventListener("click", closeToc);
    $("#eb-toc-mask").addEventListener("click", function () {
      if (state.drawerOpen) closeDrawers(); else closeToc();
    });

    // 抽屉
    $("#eb-highlight-btn").addEventListener("click", function () {
      if (state.drawerOpen === "hl") closeDrawers(); else openDrawer("hl");
    });
    $("#eb-bookmark-btn").addEventListener("click", function () {
      if (state.drawerOpen === "bm") closeDrawers(); else openDrawer("bm");
    });
    $("#eb-bm-add").addEventListener("click", function () { addBookmark(); });
    $("#eb-hl-close").addEventListener("click", closeDrawers);
    $("#eb-bm-close").addEventListener("click", closeDrawers);

    // 字号 / 主题
    $("#eb-font-dec").addEventListener("click", function () { setFontSize(-1); });
    $("#eb-font-inc").addEventListener("click", function () { setFontSize(1); });
    $("#eb-theme-toggle").addEventListener("click", cycleTheme);

    // 选区 -> 高亮菜单
    document.addEventListener("mouseup", function (e) {
      if (state.suppressSelect) return;
      if (!document.body.classList.contains("ebook-active")) return;
      if (!$("#eb-reader") || $("#eb-reader").classList.contains("hidden")) return;
      // 菜单内部点击不隐藏、不弹新菜单
      if (e.target && e.target.closest && e.target.closest(".eb-hl-menu")) return;
      if (e.target && e.target.closest && e.target.closest(".eb-hl,.eb-btn,.eb-toc,.eb-drawer,.eb-toc-mask,.eb-note-ref,.eb-note-pop")) {
        hideHlMenu();
        return;
      }
      setTimeout(function () {
        var sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.toString().trim().length === 0) {
          hideHlMenu();
          return;
        }
        var range = sel.getRangeAt(0);
        var node = range.startContainer;
        var el = node.nodeType === 3 ? node.parentElement : node;
        if (!el || !el.closest || !el.closest("#eb-content")) { hideHlMenu(); return; }
        var rect = range.getBoundingClientRect();
        var menu = $("#eb-hl-menu");
        var anchor = getAnchorOffsetInBlock(range);
        menu.innerHTML =
          '<div class="eb-hl-menu-title">添加高亮</div>' +
          '<div class="eb-hl-colors">' +
          '<span class="eb-hl-color" style="background:#ffe28a" data-color="yellow" title="黄色"></span>' +
          '<span class="eb-hl-color" style="background:#c8e6c9" data-color="green" title="绿色"></span>' +
          '<span class="eb-hl-color" style="background:#bbdefb" data-color="blue" title="蓝色"></span>' +
          '<span class="eb-hl-color" style="background:#f8bbd0" data-color="pink" title="粉色"></span>' +
          '</div>';
        menu.classList.remove("hidden");
        var x = Math.min(Math.max(rect.left + rect.width / 2 - 70, 8), window.innerWidth - 160);
        var y = Math.max(rect.top - 52, 8);
        menu.style.left = x + "px";
        menu.style.top = y + "px";
        var selText = sel.toString();
        menu.querySelectorAll(".eb-hl-color").forEach(function (c) {
          c.addEventListener("click", function () {
            var segs = selectionToRecords(selText, anchor);
            if (segs) addHighlights(segs, c.dataset.color);
            hideHlMenu();
            sel.removeAllRanges();
          });
        });
      }, 20);
    }, true);

    // 点击注释编号 -> 就地弹出注释内容
    document.addEventListener("click", function (e) {
      var ref = e.target && e.target.closest ? e.target.closest(".eb-note-ref") : null;
      if (ref) {
        e.preventDefault();
        e.stopPropagation();
        hideHlMenu();
        showNotePop(ref);
        return;
      }
      if (!(e.target && e.target.closest && e.target.closest(".eb-note-pop"))) hideNotePop();
    }, true);

    // 点击已存在高亮 -> 操作菜单
    document.addEventListener("click", function (e) {
      var mk = e.target.closest(".eb-hl");
      if (mk) {
        e.preventDefault();
        e.stopPropagation();
        hideHlMenu();
        var hlId = mk.dataset.hlid;
        showHlMenu(e, hlId);
        return;
      }
      if (!e.target.closest(".eb-hl-menu")) {
        hideHlMenu();
      }
    }, true);

    // 点击页面空白关闭菜单（点击菜单内部时不隐藏）
    document.addEventListener("mousedown", function (e) {
      if (e.target && e.target.closest && e.target.closest(".eb-hl-menu")) return;
      hideHlMenu();
    }, true);

    // 滚动：保存进度 + 目录高亮（分页模式下进度按页码记录，忽略滚动）
    var scrollTimer = null;
    window.addEventListener("scroll", function () {
      if (!document.body.classList.contains("ebook-active")) return;
      if ($("#eb-reader").classList.contains("hidden")) return;
      if (pageModePaged() && (state.pageCount || 1) > 1) return;
      if (scrollTimer) return;
      scrollTimer = setTimeout(function () {
        scrollTimer = null;
        saveProgress();
        // 目录同步：当前章节不变，高亮当前章节即可
        if (state.tocOpen) renderTocActive(state.chapterId);
      }, 400);
    }, { passive: true });

    // 页内滚动：分页模式下一页含多屏内容，滚动时同步阅读进度
    var pageScrollTimer = null;
    var contentForScroll = contentEl();
    if (contentForScroll) {
      contentForScroll.addEventListener("scroll", function () {
        if (!pageModePaged() || (state.pageCount || 1) <= 1) return;
        if (pageScrollTimer) return;
        pageScrollTimer = setTimeout(function () {
          pageScrollTimer = null;
          if (!state.chapterId) return;
          saveProgress();
        }, 400);
      }, { passive: true });
    }

    // 窗口尺寸/旋转变化后重新计算分页，保持当前页码
    var resizeTimer = null;
    window.addEventListener("resize", function () {
      if (!document.body.classList.contains("ebook-active")) return;
      if ($("#eb-reader").classList.contains("hidden")) return;
      if (!state.chapterId) return;
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () {
        resizeTimer = null;
        var keep = state.page || 1;
        var ratio = getChapterRatio();
        renderChapter(findChapter(state.chapterId), ratio);
        if (pageModePaged() && (state.pageCount || 1) > 1 && keep !== state.page) {
          setPage(Math.min(keep, state.pageCount), { silent: true });
          scrollCardTop();
        }
      }, 220);
    });

    // 翻页条：上一页 / 下一页 / 页码输入 / 快捷跳转
    bindPager();

    // 离开页面保存进度
    window.addEventListener("beforeunload", function () {
      saveProgress();
    });

    // 快捷键：Esc 关闭浮层；分页模式 ← → / PageUp PageDown 翻页
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        hideHlMenu();
        hideNotePop();
        if (state.tocOpen) closeToc();
        if (state.drawerOpen) closeDrawers();
        return;
      }
      var tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : "";
      if (tag === "input" || tag === "textarea" || (e.target && e.target.isContentEditable)) return;
      if (!document.body.classList.contains("ebook-active")) return;
      if ($("#eb-reader").classList.contains("hidden")) return;
      if (!pageModePaged() || (state.pageCount || 1) <= 1) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowRight" || e.key === "PageDown") {
        e.preventDefault();
        goNextPage();
      } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
        e.preventDefault();
        goPrevPage();
      }
    });
  }

  /* ---------- 底部提示 ---------- */
  var footTimer = null;
  function showFoot(msg) {
    $("#eb-foot-info").textContent = msg;
    if (footTimer) clearTimeout(footTimer);
    footTimer = setTimeout(function () {
      if (state.chapterId) updateProgressBar();
    }, 2500);
  }

  /* ---------- 初始化 ---------- */
  function init() {
    ensureNotePop();
    setActiveBook(BOOKS[0]);
    applyPrefs();
    bindEvents();
    renderShelf();
    renderToc();
    updatePager();
  }

  init();
})();
