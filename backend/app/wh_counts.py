"""What is on the shelf, and in which warehouse, for the pick screens (Pick & ship, kit pieces).

products.quantity_on_hand is the TOTAL across every warehouse; warehouse_stock holds the NON-main warehouses, and the main warehouse is
the rest (total minus the others), the same sums the Warehouses tab uses. A kit has no shelf count of its own (its pieces do), so kits are left out.

  warehouse_counts(db, product_ids) -> {product_id: {"total": n, "warehouses": [{"name", "qty", "main"}, ...], "dist": {...} | None}}
  dist_counts_of_parts(db, kit_id)  -> {kit_part_id: {"total": n, "warehouses": [{"name", "qty"}, ...]}}   the distributor's own count of each kit piece

The distributor's stock is read from the supplier catalog the same way the product screen's Quantities box does: Automatic Distributors
(Indiana, Nevada) and Rocky Mountain ATV (Utah, Kentucky). "dist" is None when the part has no piece linked to either catalog.
"""
from typing import Iterable

from sqlalchemy import text
from sqlalchemy.orm import Session

from app.availability import RM_SUPPLIER, SUPPLIER, wh_sql, wh_sql_for


def _dist(supplier: str, indiana, nevada, utah, kentucky) -> dict | None:
    pairs = (("Indiana", indiana), ("Nevada", nevada)) if supplier == SUPPLIER else (("Utah", utah), ("Kentucky", kentucky)) if supplier == RM_SUPPLIER else ()
    whs = [{"name": n, "qty": int(q or 0)} for n, q in pairs]
    return {"total": sum(w["qty"] for w in whs), "warehouses": whs} if whs else None


def _merge(a: dict | None, b: dict | None) -> dict | None:
    if not a or not b:
        return a or b
    whs = a["warehouses"] + b["warehouses"]
    return {"total": sum(w["qty"] for w in whs), "warehouses": whs}


def dist_counts_of_parts(db: Session, kit_id: int) -> dict[int, dict]:
    """The distributor's own count of each piece of a kit (not divided by how many the kit needs), keyed by kit_part_id."""
    try:
        rows = db.execute(
            text(
                "select k.id, si.supplier, si.qty_indiana, si.qty_nevada, si.qty_utah, si.qty_kentucky "
                "from product_kit_parts k join supplier_items si on si.id = k.supplier_item_id and si.active where k.product_id = :k"
            ),
            {"k": kit_id},
        ).all()
    except Exception:
        db.rollback()
        return {}
    return {r.id: d for r in rows if (d := _dist(r.supplier, r.qty_indiana, r.qty_nevada, r.qty_utah, r.qty_kentucky))}


def warehouse_counts(db: Session, product_ids: Iterable[int | None]) -> dict[int, dict]:
    ids = sorted({int(i) for i in product_ids if i})
    if not ids:
        return {}
    try:
        qoh = {r.id: int(r.q or 0) for r in db.execute(
            text("select id, coalesce(quantity_on_hand, 0) as q from products where id = any(cast(:i as bigint[]))"), {"i": ids}).all()}
        kits = {r.product_id for r in db.execute(
            text("select product_id from product_kit_parts where product_id = any(cast(:i as bigint[])) group by product_id having count(*) >= 2"),
            {"i": ids}).all()}
    except Exception:
        db.rollback()
        return {}
    try:
        whs = db.execute(text("select id, name, is_default from warehouses where coalesce(active, true) order by is_default desc, id")).all()
        held = {(r.product_id, r.warehouse_id): int(r.quantity or 0) for r in db.execute(
            text("select product_id, warehouse_id, quantity from warehouse_stock where product_id = any(cast(:i as bigint[]))"), {"i": ids}).all()}
    except Exception:
        db.rollback()   # the pick screens must work without the warehouse tables
        whs, held = [], {}
    dist: dict[int, dict | None] = {}
    try:
        for r in db.execute(
            text(
                f"select p.id, {wh_sql('p', 'qty_indiana')} as indiana, {wh_sql('p', 'qty_nevada')} as nevada, "
                f"{wh_sql_for('p', 'qty_utah', RM_SUPPLIER)} as utah, {wh_sql_for('p', 'qty_kentucky', RM_SUPPLIER)} as kentucky, "
                f"(select count(*) from product_kit_parts k join supplier_items sx on sx.id = k.supplier_item_id and sx.supplier = '{SUPPLIER}' where k.product_id = p.id) as ad_parts, "
                f"(select count(*) from product_kit_parts k join supplier_items sx on sx.id = k.supplier_item_id and sx.supplier = '{RM_SUPPLIER}' where k.product_id = p.id) as rm_parts "
                "from products p where p.id = any(cast(:i as bigint[]))"
            ),
            {"i": ids},
        ).all():
            dist[r.id] = _merge(_dist(SUPPLIER, r.indiana, r.nevada, 0, 0) if r.ad_parts else None,
                                _dist(RM_SUPPLIER, 0, 0, r.utah, r.kentucky) if r.rm_parts else None)
    except Exception:
        db.rollback()   # the pick screens must work without the supplier catalogs
    out: dict[int, dict] = {}
    for pid in ids:
        if pid in kits or pid not in qoh:
            continue
        total = qoh[pid]
        others = sum(held.get((pid, w.id), 0) for w in whs if not w.is_default)
        out[pid] = {
            "total": total,
            "warehouses": [
                {"name": w.name, "main": bool(w.is_default), "qty": max(0, total - others) if w.is_default else held.get((pid, w.id), 0)}
                for w in whs
            ],   # always listed, so a screen can name the warehouse when there is only one
            "dist": dist.get(pid),
        }
    return out
