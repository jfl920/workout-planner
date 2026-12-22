#!/usr/bin/env python3
"""Add a coach, or give an existing coach a new password.

    python3 scripts/add_coach.py "Name" name@example.com            # local copy
    python3 scripts/add_coach.py "Name" name@example.com --remote   # live site

The password is generated, and saved to build/coach-login-<email>.txt
(gitignored) instead of being printed. Put it in 1Password and delete the file.
"""
import argparse
import hashlib
import secrets
import subprocess
import uuid

from explore import ROOT
from export_catalogue import quote


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("name")
    ap.add_argument("email")
    ap.add_argument("--remote", action="store_true", help="the live site instead of the local copy")
    args = ap.parse_args()
    if not args.name.strip() or "@" not in args.email or "/" in args.email:
        ap.error("needs a name and an email address")

    code = secrets.token_hex(16)
    email = quote(args.email.strip())
    build = ROOT / "build"
    build.mkdir(exist_ok=True)
    sql = build / "add_coach.sql"
    sql.write_text(
        f"INSERT INTO users (id, name, email, is_coach, login_hash) VALUES ({quote(str(uuid.uuid4()))}, "
        f"{quote(args.name.strip())}, {email}, 1, {quote(hashlib.sha256(code.encode()).hexdigest())})\n"
        "ON CONFLICT (email) DO UPDATE SET name = excluded.name, is_coach = 1, login_hash = excluded.login_hash;\n"
        f"DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = {email});\n")
    try:
        subprocess.run(["npx", "wrangler", "d1", "execute", "DB", "--remote" if args.remote else "--local",
                        "--yes", "--file", str(sql)], cwd=ROOT, check=True, stdout=subprocess.DEVNULL)
    finally:
        sql.unlink()
    out = build / f"coach-login-{args.email.strip()}.txt"
    out.touch(mode=0o600)
    out.write_text(f"Email: {args.email.strip()}\nPassword: {code}\n")
    print(f"{args.name} can sign in at /coach. Login saved to {out.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
