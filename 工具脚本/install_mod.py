#!/usr/bin/env python3
"""把 MOD 覆盖安装到 eraTW 本体：先备份将被覆盖的文件，再复制。

用法:
  python install_mod.py --target <游戏根目录> --zip <mod.zip> [--dry-run]
"""
from __future__ import annotations

import argparse
import datetime as dt
import shutil
import sys
import tempfile
import zipfile
from pathlib import Path

REQUIRED_DIRS = ("ERB", "CSV")


def log(msg: str) -> None:
    print(msg, flush=True)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--target", required=True)
    ap.add_argument("--zip", dest="zip_path", required=True)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--backup-root")
    args = ap.parse_args()

    target = Path(args.target)
    zip_path = Path(args.zip_path)

    if not target.is_dir():
        raise SystemExit(f"目标目录不存在: {target}")
    missing = [d for d in REQUIRED_DIRS if not (target / d).is_dir()]
    if missing:
        raise SystemExit(f"目标目录缺少 {missing}，不像 eraTW 本体，拒绝安装")
    if not zip_path.is_file():
        raise SystemExit(f"MOD 包不存在: {zip_path}")

    stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    backup_root = Path(args.backup_root) if args.backup_root else Path(
        f"{target.parent}/_backup_{target.name}_{stamp}")

    with tempfile.TemporaryDirectory(prefix="mod_") as tmp:
        with zipfile.ZipFile(zip_path) as zf:
            bad = zf.testzip()
            if bad is not None:
                raise SystemExit(f"MOD 包损坏，首个坏条目: {bad}")
            zf.extractall(tmp)
        src_root = Path(tmp)

        entries = [p for p in src_root.rglob("*") if p.is_file()]
        overwrite: list[tuple[Path, Path]] = []
        added: list[tuple[Path, Path]] = []
        for src in entries:
            rel = src.relative_to(src_root)
            dst = target / rel
            (overwrite if dst.exists() else added).append((src, dst))

        log(f"MOD 条目 {len(entries)} 个：覆盖 {len(overwrite)}，新增 {len(added)}")

        if args.dry_run:
            for _, dst in overwrite:
                log(f"  [覆盖] {dst.relative_to(target)}")
            for _, dst in added:
                log(f"  [新增] {dst.relative_to(target)}")
            return 0

        for _, dst in overwrite:
            bak = backup_root / dst.relative_to(target)
            bak.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(dst, bak)
        if overwrite:
            log(f"已备份 {len(overwrite)} 个文件 -> {backup_root}")

        for src, dst in overwrite + added:
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
        log(f"已写入：覆盖 {len(overwrite)} 个、新增 {len(added)} 个")

        log("覆盖清单（原文件已备份）：")
        for _, dst in overwrite[:30]:
            log(f"  {dst.relative_to(target)}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
