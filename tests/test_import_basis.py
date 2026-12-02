"""Regression test for the import price-basis fix (see docs/work-log.md B-05).

Runs the REAL analyze_upload with stubbed DB/version helpers, so it needs no
PostgreSQL cluster and runs on Linux as well as on the Windows runner:
    python tests/test_import_basis.py

Cases: a pack-priced quote re-imported without a price-basis column must keep
its pack basis (not flip to unit with a leftover pack_size); an explicit switch
to unit clears pack_size unless pack_size was explicitly supplied.
"""
import sys
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from backend import quote_import as qi
from backend import quote_versions as versions


def make_old(basis, pack_size, unit_price="100.00"):
    terms = {"unit_price": unit_price, "currency": "HKD", "moq": 10, "pack_size": pack_size,
             "price_basis": basis, "freight": "included", "freight_amount": None,
             "effective_from": "2026-11-01", "effective_to": None,
             "tiers": [{"min_qty": 100, "unit_price": "80.00"}]}
    return {**terms, "id": 5, "revision": 2, "sku": "SKU-001", "supplier_id": "SUP-01",
            "evidence": {k: {"value": v, "source_name": "old.xlsx"} for k, v in terms.items()},
            "source_name": "old.xlsx", "source_url": None,
            "observed_on": "2026-11-01", "status": "approved"}


class FakeCursor:
    def fetchone(self):
        return None


class FakeDB:
    def execute(self, *a, **k):
        return FakeCursor()


captured = {}


def run_case(old, price, metadata, cells_keys):
    captured.clear()
    old_versions = [old] if old else []
    versions.baseline = lambda db, sku, supplier: old_versions
    versions.active_version = lambda vs, day: vs[0] if vs else None
    versions.catalogue = lambda db, sku, supplier: (
        {"unit_price": "10.00", "currency": "HKD"} if old else None)

    def fake_proposal(db, sku, supplier, normalized, evidence, kind, fname, qty, sh):
        captured["normalized"] = normalized
        captured["evidence"] = evidence
        return {"previous": old, "changes": [{"field": "unit_price"}], "token": "t" * 64}

    versions.proposal = fake_proposal
    versions.fingerprint = lambda *a, **k: "tok"
    cells = {k: {"sheet": "Quotes", "cell": "A2", "value": "x"} for k in cells_keys}
    cells.setdefault("unit_price", {"sheet": "Quotes", "cell": "B2", "value": str(price)})
    upload = qi.Upload(supplier_id="SUP-01", file_b64="AAAA", file_name="q.xlsx", quantity=25)
    qi.analyze_upload(FakeDB(), upload, [(2, "SKU-001", Decimal(str(price)), metadata, cells)], "hash")
    return captured["normalized"]


def check(name, got, want_basis, want_pack, want_price):
    ok = (got["price_basis"] == want_basis and got["pack_size"] == want_pack
          and got["unit_price"] == want_price)
    print(f"{'PASS' if ok else 'FAIL'} {name}: basis={got['price_basis']} "
          f"pack_size={got['pack_size']} price={got['unit_price']} "
          f"(want {want_basis}/{want_pack}/{want_price})")
    return ok


def main():
    old_pack = make_old("pack", 10)
    old_unit = make_old("unit", None)
    results = [
        check("no-basis-column inherits pack",
              run_case(old_pack, 90, {}, ["unit_price"]), "pack", 10, "90.00"),
        check("explicit unit clears pack_size",
              run_case(old_pack, 90, {"price_basis": "unit"}, ["unit_price", "price_basis"]),
              "unit", None, "90.00"),
        check("explicit unit + supplied pack_size keeps it",
              run_case(old_pack, 90, {"price_basis": "unit", "pack_size": 10},
                       ["unit_price", "price_basis", "pack_size"]), "unit", 10, "90.00"),
        check("old unit stays unit",
              run_case(old_unit, 95, {}, ["unit_price"]), "unit", None, "95.00"),
        check("first import defaults unit",
              run_case(None, 50, {}, ["unit_price"]), "unit", None, "50.00"),
        check("blank basis cell inherits pack",
              run_case(old_pack, 90, {"price_basis": None}, ["unit_price", "price_basis"]),
              "pack", 10, "90.00"),
    ]
    print(f"\n{sum(results)}/{len(results)} passed")
    return 0 if all(results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
