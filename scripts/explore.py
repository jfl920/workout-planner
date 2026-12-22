#!/usr/bin/env python3
"""Browse workouts.db in the browser.

    python3 scripts/explore.py              # serves http://127.0.0.1:8765 and opens it
    python3 scripts/explore.py --port 9000 --no-open
    python3 scripts/explore.py --db other.db

Serves explorer/index.html plus a small JSON API over a read-only connection:

    GET  /api/data   every movement with its nicknames, form steps, mistakes,
                     equipment, planes of motion and muscles; the muscles;
                     the tables and views
    POST /api/query  {"sql": "..."} -> {"columns", "rows", "truncated", "ms"}

The database is reopened on every request, so after `build_db.py` a page
refresh shows the new data. Writes are refused (the connection is read-only).
"""
import argparse
import json
import os
import sqlite3
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PAGE = ROOT / "explorer" / "index.html"
MAX_ROWS = 2000
QUERY_SECONDS = 5


def connect(db):
    con = sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    return con


def dataset(con):
    muscles = [dict(r) for r in con.execute("SELECT * FROM muscles ORDER BY id")]
    movements = [dict(r) for r in con.execute("SELECT * FROM movements ORDER BY id")]
    by_id = {}
    for m in movements:
        m.update(aliases=[], form=[], mistakes=[], equipment=[], muscles=[],
                 planes={"moves": [], "resists": []})
        by_id[m["id"]] = m

    for r in con.execute("SELECT movement_id, alias FROM movement_aliases ORDER BY rowid"):
        by_id[r[0]]["aliases"].append(r[1])
    for r in con.execute("SELECT movement_id, instruction FROM movement_form_steps ORDER BY movement_id, step"):
        by_id[r[0]]["form"].append(r[1])
    for r in con.execute("SELECT movement_id, mistake FROM movement_mistakes ORDER BY movement_id, position"):
        by_id[r[0]]["mistakes"].append(r[1])
    for r in con.execute("SELECT movement_id, equipment FROM movement_equipment ORDER BY rowid"):
        by_id[r[0]]["equipment"].append(r[1])
    try:
        for r in con.execute("""SELECT movement_id, plane, demand FROM movement_planes
                                ORDER BY movement_id, CASE plane WHEN 'sagittal' THEN 0
                                  WHEN 'frontal' THEN 1 ELSE 2 END"""):
            by_id[r[0]]["planes"][r[2]].append(r[1])
    except sqlite3.OperationalError:
        pass  # database built before planes were added
    for r in con.execute("""SELECT movement_id, muscle_id, role, concentric, eccentric, isometric, stretched
                            FROM movement_muscles ORDER BY rowid"""):
        by_id[r["movement_id"]]["muscles"].append({
            "muscle_id": r["muscle_id"], "role": r["role"],
            "concentric": bool(r["concentric"]), "eccentric": bool(r["eccentric"]),
            "isometric": bool(r["isometric"]), "stretched": bool(r["stretched"]),
        })

    tables = []
    for r in con.execute("""SELECT name, type, sql FROM sqlite_master
                            WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
                              AND name NOT LIKE 'movement_search_%'
                            ORDER BY type, rowid"""):
        try:
            count = con.execute(f'SELECT count(*) FROM "{r["name"]}"').fetchone()[0]
        except sqlite3.Error:
            count = None
        kind = "fts" if (r["sql"] or "").upper().startswith("CREATE VIRTUAL") else r["type"]
        tables.append({"name": r["name"], "type": kind, "sql": r["sql"], "rows": count})

    return {"movements": movements, "muscles": muscles, "tables": tables}


def run_query(con, sql):
    deadline = time.monotonic() + QUERY_SECONDS
    con.set_progress_handler(lambda: int(time.monotonic() > deadline), 10000)
    start = time.monotonic()
    cur = con.execute(sql)
    columns = [d[0] for d in cur.description] if cur.description else []
    rows = [list(r) for r in cur.fetchmany(MAX_ROWS + 1)]
    truncated = len(rows) > MAX_ROWS
    return {
        "columns": columns,
        "rows": rows[:MAX_ROWS],
        "truncated": truncated,
        "ms": round((time.monotonic() - start) * 1000, 1),
    }


class Handler(BaseHTTPRequestHandler):
    db = None

    def log_message(self, fmt, *args):
        pass

    def send(self, status, body, ctype="application/json"):
        if not isinstance(body, bytes):
            body = json.dumps(body, default=str).encode()
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path in ("/", "/index.html"):
            return self.send(200, PAGE.read_bytes(), "text/html; charset=utf-8")
        if path == "/api/data":
            con = connect(self.db)
            try:
                return self.send(200, dataset(con))
            finally:
                con.close()
        self.send(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/api/query":
            return self.send(404, {"error": "not found"})
        try:
            length = int(self.headers.get("Content-Length") or 0)
            sql = json.loads(self.rfile.read(length) or b"{}").get("sql", "").strip()
        except (ValueError, AttributeError):
            return self.send(400, {"error": "expected JSON body {\"sql\": \"...\"}"})
        if not sql:
            return self.send(400, {"error": "empty query"})
        con = connect(self.db)
        try:
            return self.send(200, run_query(con, sql))
        except sqlite3.Warning:
            return self.send(400, {"error": "Only one statement at a time."})
        except sqlite3.OperationalError as e:
            msg = "Query took longer than %d s and was stopped." % QUERY_SECONDS if "interrupt" in str(e) else str(e)
            return self.send(400, {"error": msg})
        except sqlite3.Error as e:
            return self.send(400, {"error": str(e)})
        finally:
            con.close()


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--db", type=Path, default=ROOT / "workouts.db")
    ap.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8765)),
                    help="default: $PORT, else 8765")
    ap.add_argument("--no-open", action="store_true", help="don't open a browser tab")
    args = ap.parse_args()

    db = args.db.resolve()
    if not db.exists():
        raise SystemExit(f"{db} not found; run python3 scripts/build_db.py first")
    Handler.db = db
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    url = f"http://127.0.0.1:{args.port}/"
    print(f"Exploring {db.name} at {url}  (Ctrl+C to stop)")
    if not args.no_open:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
