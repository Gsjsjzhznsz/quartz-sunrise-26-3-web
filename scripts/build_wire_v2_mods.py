#!/usr/bin/env python3
"""Workspace-shared Sunrise Wire ABI v2 batch mod builder.

Compiles `sunrise-mod-api` (with `features = ["wasm-guest"]`) ONCE in a shared
Cargo workspace, then builds every compatible `sunrise-mod-api` mod in
`--mods-dir` into a standalone `wasm32-unknown-unknown` `.smod` package
(zero `dylink.0` dependency, ABI fingerprint `0x87b8460c8db98475`).
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tomllib
import zipfile
from pathlib import Path


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 16), b""):
            h.update(chunk)
    return h.hexdigest()


def find_manifest(mod_dir: Path) -> tuple[Path | None, dict]:
    for name in ("sunrise-mod.toml", "horizon-mod.toml"):
        p = mod_dir / name
        if p.is_file():
            try:
                return p, tomllib.loads(p.read_text(encoding="utf-8"))
            except Exception:
                return p, {}
    return None, {}


def rewrite_member_cargo(cargo_text: str, api_path: str, pkg_name: str, lib_name: str) -> str:
    text = re.sub(
        r'^(\s*)(?:sunrise-mod-api|horizon-mod-api)\s*=\s*(?:\{[^\n]*\}|"[^"]*")\s*$',
        lambda m: f'{m.group(1)}sunrise-mod-api = {{ path = "{api_path}", features = ["wasm-guest"] }}',
        cargo_text,
        flags=re.MULTILINE,
    )
    text = re.sub(
        r'^(\s*)([A-Za-z0-9_-]+)\s*=\s*\{[^\n]*package\s*=\s*"(?:sunrise-mod-api|horizon-mod-api)"[^\n]*\}\s*$',
        lambda m: f'{m.group(1)}{m.group(2)} = {{ package = "sunrise-mod-api", path = "{api_path}", features = ["wasm-guest"] }}',
        text,
        flags=re.MULTILINE,
    )
    # Strip workspace / profile / patch sections (defined at workspace root)
    text = re.sub(r'\n\[workspace\][\s\S]*?(?=\n\[|\Z)', '', text)
    text = re.sub(r'\n\[profile\.[^\]]+\][\s\S]*?(?=\n\[|\Z)', '', text)
    text = re.sub(r'\n\[patch\.[^\]]+\][\s\S]*?(?=\n\[|\Z)', '', text)
    # Uniquify package name under [package]
    text = re.sub(
        r'(^\[package\][\s\S]*?^\s*name\s*=\s*)"[^"]+"',
        rf'\1"{pkg_name}"',
        text,
        count=1,
        flags=re.MULTILINE,
    )
    # Ensure [lib] has unique name + cdylib crate-type
    if re.search(r'^\[lib\]', text, re.MULTILINE):
        if re.search(r'^\s*crate-type\s*=', text, re.MULTILINE):
            text = re.sub(
                r'^\s*crate-type\s*=\s*\[[^\]]*\]',
                'crate-type = ["cdylib"]',
                text,
                count=1,
                flags=re.MULTILINE,
            )
        else:
            text = re.sub(
                r'^(\[lib\]\s*\n)',
                r'\1crate-type = ["cdylib"]\n',
                text,
                count=1,
                flags=re.MULTILINE,
            )
        if re.search(r'^\s*name\s*=', text[text.find('[lib]'):], re.MULTILINE):
            head, tail = text.split('[lib]', 1)
            tail = re.sub(r'^\s*name\s*=\s*"[^"]+"', f'name = "{lib_name}"', tail, count=1, flags=re.MULTILINE)
            text = head + '[lib]' + tail
        else:
            text = re.sub(r'^(\[lib\]\s*\n)', rf'\1name = "{lib_name}"\n', text, count=1, flags=re.MULTILINE)
    else:
        text += f'\n[lib]\nname = "{lib_name}"\ncrate-type = ["cdylib"]\n'
    return text


def strip_native_manifest(toml_text: str) -> str:
    """Strip [native]/[runtime]/[internals]/builtin so Package::is_code() is false
    and sunrise-mod-host mounts assets/data + WasmBridgeMod for Wire v2 .smod archives."""
    out: list[str] = []
    skipping = False
    for line in toml_text.splitlines():
        s = line.strip()
        m = re.match(r"^\[\[?\s*([^\]\s]+)\s*\]\]?$", s)
        if m:
            sec = m.group(1).lower()
            if (
                sec == "native" or sec.startswith("native.")
                or sec == "runtime" or sec.startswith("runtime.")
                or sec == "internals" or sec.startswith("internals.")
            ):
                skipping = True
                continue
            skipping = False
            out.append(line)
            continue
        if skipping:
            continue
        if re.match(r"^(?:builtin|internals)\s*=", s):
            continue
        out.append(line)
    return re.sub(r"\n{3,}", "\n\n", "\n".join(out)).rstrip() + "\n"


def package_smod(mod_dir: Path, wasm_path: Path, out_path: Path, manifest_path: Path | None) -> None:
    with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.write(wasm_path, "mod.wasm")
        if manifest_path and manifest_path.is_file():
            cleaned = strip_native_manifest(manifest_path.read_text(encoding="utf-8", errors="replace"))
            zf.writestr("sunrise-mod.toml", cleaned.encode("utf-8"))
        for subdir in ("assets", "data"):
            base = mod_dir / subdir
            if base.is_dir():
                for f in sorted(base.rglob("*")):
                    if f.is_file():
                        zf.write(f, f.relative_to(mod_dir).as_posix())


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--mods-dir", required=True)
    ap.add_argument("--api-dir", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--work-dir", default="/tmp/wirev2-ws")
    ap.add_argument("--target-dir", default="/tmp/wirev2-ws-target")
    ap.add_argument("--repo", default="Gsjsjzhznsz/quartz-sunrise-26-3-web")
    ap.add_argument("--tag", default="wire-v2-mods")
    ap.add_argument("--engine-commit", default="0b8fa8e0")
    ap.add_argument("--timeout", type=int, default=180)
    args = ap.parse_args()

    mods_dir = Path(args.mods_dir).resolve()
    api_dir = Path(args.api_dir).resolve()
    out_dir = Path(args.out_dir).resolve()
    ws_dir = Path(args.work_dir).resolve()
    target_dir = Path(args.target_dir).resolve()

    out_dir.mkdir(parents=True, exist_ok=True)
    if ws_dir.exists():
        shutil.rmtree(ws_dir)
    (ws_dir / "crates").mkdir(parents=True, exist_ok=True)

    api_path = api_dir.as_posix()
    staged: list[tuple[str, str, str, Path]] = []

    for mod_dir in sorted(mods_dir.iterdir()):
        if not mod_dir.is_dir():
            continue
        cp = mod_dir / "Cargo.toml"
        if not cp.is_file():
            continue
        raw = cp.read_text(encoding="utf-8", errors="ignore")
        if "sunrise-mod-api" not in raw:
            continue
        if not (mod_dir / "src" / "lib.rs").is_file():
            continue

        slug = mod_dir.name
        pkg_name = "wv2-" + re.sub(r"[^a-zA-Z0-9_-]", "-", slug)
        lib_name = "wv2_" + re.sub(r"[^a-zA-Z0-9_]", "_", slug)
        dst = ws_dir / "crates" / slug
        shutil.copytree(
            mod_dir,
            dst,
            ignore=shutil.ignore_patterns("target", ".git", "assets", "data", "*.smod", "*.hmod", "*.wasm", "Cargo.lock"),
        )
        new_cargo = rewrite_member_cargo(raw, api_path, pkg_name, lib_name)
        try:
            tomllib.loads(new_cargo)
        except Exception as e:
            shutil.rmtree(dst, ignore_errors=True)
            print(f"SKIP-TOML {slug}: {e}")
            continue
        bad_rel = False
        for m in re.finditer(r'path\s*=\s*"([^"]+)"', new_cargo):
            pstr = m.group(1)
            if not pstr.startswith("/") and not (dst / pstr).exists():
                bad_rel = True
                break
        if bad_rel:
            shutil.rmtree(dst, ignore_errors=True)
            print(f"SKIP-RELPATH {slug}")
            continue

        (dst / "Cargo.toml").write_text(new_cargo, encoding="utf-8")
        staged.append((slug, pkg_name, lib_name, mod_dir))

    members_toml = ",\n".join(f'  "crates/{s}"' for s, _, _, _ in staged)
    (ws_dir / "Cargo.toml").write_text(
        f'[workspace]\nresolver = "2"\nmembers = [\n{members_toml}\n]\n\n'
        f'[profile.release]\nopt-level = "s"\nstrip = true\npanic = "unwind"\n',
        encoding="utf-8",
    )
    print(f"Staged {len(staged)} sunrise-mod-api mods into {ws_dir}", flush=True)

    env = os.environ.copy()
    env["CARGO_TARGET_DIR"] = str(target_dir)

    # Pre-warm shared sunrise-mod-api once
    warm_pkg = next((p for s, p, _, _ in staged if s == "appleskin"), staged[0][1])
    print(f"Pre-warming shared sunrise-mod-api via {warm_pkg}...", flush=True)
    warm = subprocess.run(
        ["cargo", "build", "--release", "--target", "wasm32-unknown-unknown", "-p", warm_pkg],
        cwd=ws_dir,
        env=env,
        capture_output=True,
        text=True,
        timeout=600,
    )
    if warm.returncode != 0:
        print(warm.stderr[-1200:], file=sys.stderr)
        return 1

    succeeded = []
    failed = []

    for i, (slug, pkg_name, lib_name, mod_dir) in enumerate(staged, 1):
        manifest_path, manifest = find_manifest(mod_dir)
        mod_meta = (
            manifest.get("mod", {})
            if isinstance(manifest, dict) and isinstance(manifest.get("mod"), dict)
            else (manifest if isinstance(manifest, dict) else {})
        )
        mod_id = str(mod_meta.get("id") or manifest.get("id") or slug)
        version = str(mod_meta.get("version") or manifest.get("version") or "0.1.0")
        mod_name = str(mod_meta.get("name") or manifest.get("name") or slug)
        mod_desc = str(mod_meta.get("description") or manifest.get("description") or "")
        mod_side = str(mod_meta.get("side") or manifest.get("side") or "both")
        safe_ver = re.sub(r"[^A-Za-z0-9._-]", "_", version)
        asset_name = f"{slug}-{safe_ver}-wirev2.smod"
        out_path = out_dir / asset_name

        try:
            proc = subprocess.run(
                ["cargo", "build", "--release", "--target", "wasm32-unknown-unknown", "-p", pkg_name],
                cwd=ws_dir,
                env=env,
                capture_output=True,
                text=True,
                timeout=args.timeout,
            )
        except subprocess.TimeoutExpired:
            failed.append({"slug": slug, "error": f"timeout (>{args.timeout}s)"})
            print(f"[{i}/{len(staged)}] TIMEOUT {slug}", flush=True)
            continue

        if proc.returncode != 0:
            errs = [l for l in proc.stderr.splitlines() if l.startswith("error")][:2]
            failed.append({"slug": slug, "error": " | ".join(errs) or proc.stderr[-200:]})
            print(f"[{i}/{len(staged)}] FAIL    {slug}: {' | '.join(errs)[:120]}", flush=True)
            continue

        wasm_path = target_dir / "wasm32-unknown-unknown" / "release" / f"{lib_name}.wasm"
        if not wasm_path.is_file():
            failed.append({"slug": slug, "error": "missing wasm"})
            print(f"[{i}/{len(staged)}] FAIL    {slug}: missing wasm", flush=True)
            continue

        wasm_bytes = wasm_path.read_bytes()
        if b"sr_wire_v2_abi" not in wasm_bytes:
            failed.append({"slug": slug, "error": "missing sr_wire_v2_abi"})
            print(f"[{i}/{len(staged)}] FAIL    {slug}: missing sr_wire_v2_abi", flush=True)
            continue

        package_smod(mod_dir, wasm_path, out_path, manifest_path)
        wasm_path.unlink(missing_ok=True)
        succeeded.append(
            {
                "slug": slug,
                "id": mod_id,
                "name": mod_name,
                "description": mod_desc,
                "side": mod_side,
                "version": version,
                "abi": "wire-v2",
                "asset": asset_name,
                "size": out_path.stat().st_size,
                "wasm_size": len(wasm_bytes),
                "sha256": sha256_file(out_path),
                "download_url": f"https://github.com/{args.repo}/releases/download/{args.tag}/{asset_name}",
            }
        )
        print(f"[{i}/{len(staged)}] OK      {slug} -> {asset_name} ({out_path.stat().st_size // 1024} KB)", flush=True)

    index = {
        "schema": "sunrise-wire-v2-index/1",
        "engine_commit": args.engine_commit,
        "abi_fingerprint": "0x87b8460c8db98475",
        "generated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "total": len(succeeded),
        "failed_count": len(failed),
        "mods": succeeded,
    }
    (out_dir / "wire-v2-index.json").write_text(
        json.dumps(index, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"\n=== DONE: {len(succeeded)} built, {len(failed)} failed ===", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
