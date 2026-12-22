#!/usr/bin/env python3
"""Export the movement catalogue from workouts.db for the web app.

    python3 scripts/export_catalogue.py

Writes:
  explorer/data.json    what the explorer page loads
  build/movements.sql   adds or updates the movements workouts can refer to;
                        safe to re-run, never touches users or workouts
"""
import json

from explore import ROOT, connect, dataset


def quote(s):
    return "'" + s.replace("'", "''") + "'"


def main():
    con = connect(ROOT / "workouts.db")
    data = dataset(con)
    con.close()
    data["tables"] = []  # the SQL console only exists in explore.py
    (ROOT / "explorer" / "data.json").write_text(json.dumps(data, separators=(",", ":")))

    cols = ("slug", "name", "body_region", "load_type")
    rows = ",\n".join("(" + ", ".join(quote(m[c]) for c in cols) + ")" for m in data["movements"])
    out = ROOT / "build" / "movements.sql"
    out.parent.mkdir(exist_ok=True)
    out.write_text(
        f"INSERT INTO movements ({', '.join(cols)}) VALUES\n{rows}\n"
        "ON CONFLICT (slug) DO UPDATE SET "
        + ", ".join(f"{c} = excluded.{c}" for c in cols[1:]) + ";\n")
    print(f"exported {len(data['movements'])} movements")


if __name__ == "__main__":
    main()
