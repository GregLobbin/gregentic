#!/usr/bin/env python3
"""Make the downloadable PDF of a Market Health Check report (the report as published, no live overlay).

Usage (from the repo root):  python3 mhc/tools/make_pdf.py [REPORT_KEY ...]
  REPORT_KEY is a report's file name without .json (e.g. 2026-12-20 or 2026-11-20-r1).
  With no keys, it makes PDFs for every report in mhc/reports/index.json that has none yet.
Writes mhc/reports/<key>.pdf and sets "pdf": true on that entry in mhc/reports/index.json.
Needs: pip install playwright && python3 -m playwright install chromium
"""
import functools, http.server, json, pathlib, sys, threading

ROOT = pathlib.Path(__file__).resolve().parents[2]
REPORTS = ROOT / "mhc" / "reports"

def serve():
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *a, **k): pass
    h = functools.partial(Quiet, directory=str(ROOT))
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), h)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv

def main(keys):
    from playwright.sync_api import sync_playwright
    idx_path = REPORTS / "index.json"
    idx = json.loads(idx_path.read_text())
    entries = idx["reports"]
    key_of = lambda e: e.get("id") or e["date"]
    if not keys:
        keys = [key_of(e) for e in entries if not (REPORTS / f"{key_of(e)}.pdf").exists()]
    srv = serve(); port = srv.server_address[1]
    made = []
    with sync_playwright() as p:
        b = p.chromium.launch()
        for k in keys:
            if not (REPORTS / f"{k}.json").exists():
                print(f"skip {k}: no report file"); continue
            pg = b.new_page(viewport={"width": 1000, "height": 1300})
            pg.goto(f"http://127.0.0.1:{port}/mhc/?pdf=1#{k}")
            pg.wait_for_function("window.__mhcReady===true", timeout=30000)
            pg.wait_for_timeout(500)
            out = REPORTS / f"{k}.pdf"
            pg.pdf(path=str(out), format="Letter", print_background=True,
                   margin={"top": "14mm", "bottom": "16mm", "left": "12mm", "right": "12mm"},
                   display_header_footer=True, header_template="<span></span>",
                   footer_template='<div style="font-size:8px;color:#5b6b7b;width:100%;text-align:center;font-family:Arial">'
                                   'Gregentic Market Health Check · page <span class="pageNumber"></span> of <span class="totalPages"></span></div>')
            pg.close()
            made.append(k); print(f"made {out.relative_to(ROOT)} ({out.stat().st_size//1024} KB)")
        b.close()
    srv.shutdown()
    for e in entries:
        if key_of(e) in made or (REPORTS / f"{key_of(e)}.pdf").exists():
            e["pdf"] = True
    idx_path.write_text(json.dumps(idx, indent=1, ensure_ascii=False) + "\n")

if __name__ == "__main__":
    main(sys.argv[1:])
