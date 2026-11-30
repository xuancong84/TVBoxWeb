#!/usr/bin/env python3
"""抓取 https://www.juwanhezi.com/jsonlist?type=one 页面上的全部线路 URL。

页面的「加载更多」按钮实际是 POST /ajax/load（page=source, type=one, paged=N），
所以这里直接请求该接口分页拉取，不需要浏览器。只用标准库。

用法：
  python3 fetch-juwan.py                 # 每行「名称<TAB>URL」打印到 stdout
  python3 fetch-juwan.py --urls          # 只输出 URL
  python3 fetch-juwan.py --json -o a.json
  python3 fetch-juwan.py --type one --ok # 只要「正常」线路（data-status=0）
"""
import argparse, html, json, re, sys, urllib.parse, urllib.request

BASE = "https://www.juwanhezi.com"
UA = "Mozilla/5.0 (X11; Linux) AppleWebKit/537.36 Chrome/120 Safari/537.36"
ROW = re.compile(r'<div class="py-2 row border-bottom">(.*?)(?=<div class="py-2 row border-bottom">|\Z)', re.S)


def req(url, data=None):
    r = urllib.request.Request(url, data=data, headers={
        "User-Agent": UA, "Referer": BASE + "/jsonlist", "X-Requested-With": "XMLHttpRequest"})
    with urllib.request.urlopen(r, timeout=30) as f:
        return f.read().decode("utf-8", "replace")


def parse(frag):
    out = []
    for m in ROW.finditer(frag):
        b = m.group(1)
        u = re.search(r'<input[^>]*class="form-control"[^>]*value="([^"]*)"', b)
        if not u:
            continue
        n = re.search(r'<label[^>]*>(.*?)</label>', b, re.S)
        st = re.search(r'data-status="(\d+)"', b)
        sp = re.search(r'data-speed="(\d+)"', b)
        tm = re.search(r'data-time="([^"]*)"', b)
        out.append({
            "name": html.unescape(re.sub(r"<[^>]+>", "", n.group(1))).strip() if n else "",
            "url": html.unescape(u.group(1)).strip(),
            "status": int(st.group(1)) if st else None,  # 0=正常
            "speed_ms": int(sp.group(1)) if sp else None,
            "checked": tm.group(1) if tm else "",
        })
    return out


def fetch_all(typ="one", max_pages=100):
    page = req(f"{BASE}/jsonlist?type={typ}")
    items = parse(page)
    m = re.search(r"本页共 (\d+) 条", page)
    total = int(m.group(1)) if m else None
    seen = {i["url"] for i in items}
    paged = 2
    while paged <= max_pages and (total is None or len(items) < total):
        body = urllib.parse.urlencode({"page": "source", "type": typ, "action": "load",
                                       "paged": paged, "append": "list-home"}).encode()
        frag = req(f"{BASE}/ajax/load", body)
        if not frag.strip():
            break
        new = [i for i in parse(frag) if i["url"] not in seen]
        if not new:
            break
        for i in new:
            seen.add(i["url"])
        items += new
        paged += 1
    return items, total


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--type", default="one", help="jsonlist 的 type 参数（默认 one）")
    ap.add_argument("--urls", action="store_true", help="只输出 URL")
    ap.add_argument("--json", action="store_true", help="输出 JSON（含名称/状态/速度/检测时间）")
    ap.add_argument("--ok", action="store_true", help="只保留状态正常的线路")
    ap.add_argument("-o", "--output", help="写入文件（默认 stdout）")
    a = ap.parse_args()
    items, total = fetch_all(a.type)
    if a.ok:
        items = [i for i in items if i["status"] == 0]
    if a.json:
        text = json.dumps(items, ensure_ascii=False, indent=1)
    elif a.urls:
        text = "\n".join(i["url"] for i in items)
    else:
        text = "\n".join(f'{i["name"]}\t{i["url"]}' for i in items)
    if a.output:
        open(a.output, "w", encoding="utf-8").write(text + "\n")
    else:
        print(text)
    print(f"共 {len(items)} 条" + (f"（页面声明 {total} 条）" if total else ""), file=sys.stderr)


if __name__ == "__main__":
    main()
