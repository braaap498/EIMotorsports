"""
Approved ALTERNATIVE parts for kit pieces.

An alternative is a pair of SINGLE-part products (the ones that hold stock) that fit the same machine, so either can stand in for the other
in every kit that uses the part. The pair is stored once and works both ways. qty_ratio = units of B used per unit of A.

  - Kit availability adds the alternatives' free stock (see stock.kit_shelf_sql), so a kit whose original piece is at 0 can still be listed.
  - When a picker swaps a piece at pick time, the ALTERNATIVE's quantity drops and the original is left unchanged (stock.take_kit_components).
"""
import logging
import re
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.auth import AuthUser, current_user, needs, require_route_access
from app.database import _session_factory, get_db
from app.images import thumb_url
from app.wh_counts import dist_counts_of_parts, warehouse_counts
from app.stock import available_sql, same_part_sql

log = logging.getLogger(__name__)

router = APIRouter(prefix="/inventory/alternatives", tags=["admin-inventory"], dependencies=[Depends(require_route_access)])


def ensure_tables() -> None:
    """Called once at startup (main.py)."""
    db = _session_factory()()
    try:
        for stmt in (
            "create table if not exists part_alternatives ("
            " id bigserial primary key,"
            " product_a bigint not null references products(id) on delete cascade,"
            " product_b bigint not null references products(id) on delete cascade,"
            " qty_ratio numeric not null default 1 check (qty_ratio > 0),"
            " created_by text, created_at timestamptz default now(),"
            " check (product_a <> product_b))",
            "create unique index if not exists part_alt_uq on part_alternatives (least(product_a, product_b), greatest(product_a, product_b))",
        ):
            db.execute(text(stmt))
        db.commit()
    except Exception:
        db.rollback()
        log.exception("could not set up the part_alternatives table")
    finally:
        db.close()


def _is_single(db: Session, pid: int) -> bool:
    return (db.execute(text("select count(*) from product_kit_parts where product_id = :p"), {"p": pid}).scalar() or 0) == 1


def _piece_qty(db: Session, pid: int) -> int:
    """The quantity set on a single-part product's own line: how many pieces one unit of it holds (a "Set of 3" holds 3)."""
    return int(db.execute(text("select max(greatest(coalesce(quantity, 1), 1)) from product_kit_parts where product_id = :p"), {"p": pid}).scalar() or 1)


def alternatives_of(db: Session, product_id: int) -> list:
    """Every alternative of a product (either direction): id, product_id, sku, title, qty_ratio (units of THAT alternative used per unit of
    this product), available."""
    return db.execute(
        text(
            f"""
            select pa.id, p2.id as product_id, p2.sku_display as sku, p2.title,
                   case when pa.product_a = :p then pa.qty_ratio else 1.0 / pa.qty_ratio end as qty_ratio,
                   {available_sql('p2')} as available
            from part_alternatives pa
            join products p2 on p2.id = (case when pa.product_a = :p then pa.product_b else pa.product_a end)
            where pa.product_a = :p or pa.product_b = :p
            order by p2.sku_display
            """
        ),
        {"p": product_id},
    ).all()


def stock_products_for_kit_part(db: Session, kit_part_id: int) -> list[int]:
    """The single-part products that ARE this kit line's part (they hold its stock)."""
    return [
        r.id
        for r in db.execute(
            text(
                "select distinct k2.product_id as id from product_kit_parts k join product_kit_parts k2 on " + same_part_sql("k", "k2") + " "
                "where k.id = :kl and (select count(*) from product_kit_parts k3 where k3.product_id = k2.product_id) = 1"
            ),
            {"kl": kit_part_id},
        ).all()
    ]


def validate_substitutions(db: Session, kit_id: int, subs: dict, units: int = 1) -> None:
    """Raises 400 unless the product is a KIT and every {kit_part_id: alt_product_id} is a line of that kit, an approved alternative of the
    product that is that part, and has enough FREE stock (on hand minus set aside) for the units that use it. A value may also be {"alt": id, "units": n} for a split: n PIECES of that kit piece come off the alternative, the rest off the original. Alternatives are for kits only, never single parts."""
    if not subs:
        return
    if (db.execute(text("select count(*) from product_kit_parts where product_id = :p"), {"p": kit_id}).scalar() or 0) < 2:
        raise HTTPException(400, "Alternative parts can only be used for kits, not for a single part.")
    need_total: dict[int, float] = {}

    def qty_of(kit_line: int) -> int:
        return int(db.execute(text("select greatest(coalesce(quantity, 1), 1) from product_kit_parts where id = :k"), {"k": kit_line}).scalar() or 1)

    for kl, alt in subs.items():
        pieces_total = qty_of(kl) * max(int(units), 1)
        alt_units = pieces_total  # pieces that come off the alternative: all of them, unless this is a split
        if isinstance(alt, dict):  # a split: some pieces come off the alternative, the rest off the original
            alt_units = int(alt.get("units") or 0)
            alt = alt["alt"]
            if alt_units < 1 or alt_units > pieces_total:
                raise HTTPException(400, "More pieces use the alternative than this pick needs.")
        owner = db.execute(text("select product_id from product_kit_parts where id = :k"), {"k": kl}).scalar()
        if owner != kit_id:
            raise HTTPException(400, "A part to replace is not a piece of that kit.")
        qty = db.execute(text("select greatest(coalesce(quantity, 1), 1) from product_kit_parts where id = :k"), {"k": kl}).scalar() or 1
        ratio = None
        for orig in stock_products_for_kit_part(db, kl):
            row = db.execute(
                text("select qty_ratio, product_a from part_alternatives where (product_a = :a and product_b = :b) or (product_a = :b and product_b = :a)"),
                {"a": orig, "b": alt},
            ).first()
            if row:
                r = float(row.qty_ratio)
                ratio = r if row.product_a == orig else 1.0 / max(r, 0.0001)
                break
        if ratio is None:
            raise HTTPException(400, "That part is not an approved alternative for this kit piece.")
        if abs(ratio - 1.0) > 1e-9:
            raise HTTPException(400, "That alternative is not a 1-for-1 swap, so it can't be used.")
        per = _piece_qty(db, alt)  # pieces one unit of the alternative holds; the pieces the kit needs are converted into alternative units with it
        need_total[alt] = need_total.get(alt, 0.0) + alt_units * ratio / max(per, 1)
    for alt, need in need_total.items():
        row = db.execute(text(f"select sku_display, {available_sql('p')} as q from products p where p.id = :i"), {"i": alt}).first()
        if not row or row.q < int(-(-need // 1)):
            raise HTTPException(400, f"Not enough free stock of alternative {row.sku_display if row else alt} (some is set aside for other orders) to use it for this pick.")


def validate_single_swap(db: Session, orig_id: int, alt_id: int, units: int) -> None:
    """Raises 400 unless alt_id is an approved 1-for-1 alternative of the ORDERED single part orig_id and has enough FREE stock (on hand minus
    set aside) to cover `units` of it. Pieces are converted like a kit swap (units x pieces per unit of the original / pieces per unit of the
    alternative, rounded up). Kits do not use this: their pieces are swapped one by one (validate_substitutions)."""
    if orig_id == alt_id:
        raise HTTPException(400, "A part can't be its own alternative.")
    for pid in (orig_id, alt_id):
        if not _is_single(db, pid):
            raise HTTPException(400, "Alternatives are for single parts here. A kit swaps its pieces one by one.")
    row = db.execute(
        text("select qty_ratio from part_alternatives where (product_a = :a and product_b = :b) or (product_a = :b and product_b = :a)"),
        {"a": orig_id, "b": alt_id},
    ).first()
    if not row:
        raise HTTPException(400, "That part is not an approved alternative for the part on the order.")
    if abs(float(row.qty_ratio) - 1.0) > 1e-9:
        raise HTTPException(400, "That alternative is not a 1-for-1 swap, so it can't be used.")
    need = max(1, -(-int(units) * _piece_qty(db, orig_id) // max(_piece_qty(db, alt_id), 1)))
    r = db.execute(text(f"select sku_display, {available_sql('p')} as q from products p where p.id = :i"), {"i": alt_id}).first()
    if not r or r.q < need:
        raise HTTPException(400, f"Not enough free stock of alternative {r.sku_display if r else alt_id} (some is set aside for other orders) to use it for this pick.")


@router.get("")
@needs("inventory.ship")
def list_for_product(product_id: int = Query(...), db: Session = Depends(get_db)):
    return {"items": [dict(r._mapping) for r in alternatives_of(db, product_id)]}


def _label_parts(label) -> list[str]:
    """The parts written in a kit's custom label (joined by "xx", any letter case)."""
    return [t.strip() for t in re.split(r"xx", (label or "").strip(), flags=re.I) if t.strip()]


# Column heading -> the order-by the server uses (same headings as the Products list, plus the pieces count).
_KIT_SORTS = {
    "sku": "p.sku_display",
    "label": "lower(coalesce(p.custom_label_sku, ''))",
    "title": "lower(p.title)",
    "pieces": "pieces_saved",
}


@router.get("/kits")
@needs("inventory.ship")
def list_kits(
    q: str = Query("", max_length=100),
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    sort: str = Query("title"),
    dir: str = Query("asc"),
    db: Session = Depends(get_db),
):
    """ONLY kits, for the Alternatives screen: a product whose custom label lists two or more parts joined by "xx", or that has two or more
    saved kit pieces. pieces_saved = how many pieces are saved on it (0 means the label says kit but the pieces were never saved).
    Each row also carries the product's main photo (thumb), like the Products list. sort = sku | label | title | pieces, dir = asc | desc."""
    params = {"q": q.strip(), "like": f"%{q.strip()}%", "lim": limit, "off": offset}
    where = (
        "(coalesce((select count(*) from product_kit_parts k where k.product_id = p.id), 0) >= 2 "
        " or coalesce(array_length(array_remove(regexp_split_to_array(btrim(coalesce(p.custom_label_sku, '')), 'xx', 'i'), ''), 1), 0) >= 2) "
        "and (:q = '' or p.title ilike :like or p.sku_display ilike :like or p.custom_label_sku ilike :like)"
    )
    order_col = _KIT_SORTS.get(sort, _KIT_SORTS["title"])
    order_dir = "desc" if dir == "desc" else "asc"
    total = db.execute(text(f"select count(*) from products p where {where}"), params).scalar() or 0
    rows = db.execute(
        text(
            "select p.id, p.sku_display as sku, p.title, p.custom_label_sku as label, "
            "(select count(*) from product_kit_parts k where k.product_id = p.id) as pieces_saved "
            f"from products p where {where} order by {order_col} {order_dir}, p.title, p.id limit :lim offset :off"
        ),
        params,
    ).all()
    items = [{**dict(r._mapping), "pieces_saved": int(r.pieces_saved)} for r in rows]
    # each kit's main photo, one query for the whole page
    thumbs: dict = {}
    if items:
        for t in db.execute(
            text(
                "select distinct on (product_id) product_id, image_key, source_url from product_photos "
                "where product_id = any(cast(:ids as bigint[])) and not coalesce(hidden, false) "
                "order by product_id, is_primary desc, sort_order, id"
            ),
            {"ids": [i["id"] for i in items]},
        ).all():
            thumbs[t.product_id] = thumb_url(t.image_key) or t.source_url
    for i in items:
        i["thumb"] = thumbs.get(i["id"])
    return {"total": int(total), "items": items}


@router.get("/by-kit/{kit_id}")
@needs("inventory.ship")
def by_kit(kit_id: int, db: Session = Depends(get_db)):
    """Each piece of a kit with its stock product(s) and their approved alternatives, for the pick screens and the setup screen.
    Shape: {kit_id, is_kit, parts: [{kit_part_id, part_number, quantity, stock: [{id, sku, title, quantity_on_hand, alternatives: [...]}]}]}.
    quantity_on_hand here is the FREE stock (on hand minus set aside). A product that is not a kit (fewer than 2 lines) returns parts = []."""
    lines = db.execute(
        text("select id, part_number, quantity from product_kit_parts where product_id = :k order by sort_order, id"), {"k": kit_id}
    ).all()
    if len(lines) < 2:
        label = db.execute(text("select custom_label_sku from products where id = :k"), {"k": kit_id}).scalar()
        return {"kit_id": kit_id, "is_kit": False, "parts": [], "label": label, "label_parts": _label_parts(label), "pieces_saved": len(lines)}
    # The numbers a picker can read: the distributor SKU (part_number, what goes on the PO) and the manufacturer number, plus which of the
    # two the kit's custom label is written with, so the pick screen can lead with the number that matches the label.
    label = db.execute(text("select custom_label_sku from products where id = :k"), {"k": kit_id}).scalar()
    norm = lambda v: re.sub(r"[^A-Z0-9]", "", str(v or "").upper())
    in_label = {norm(t) for t in _label_parts(label)}
    nums = {
        r.id: r
        for r in db.execute(
            text(
                "select k.id, nullif(btrim(coalesce(k.mfr_number, si.mfr_number, mi.mfr_number, '')), '') as mfr, coalesce(k.label_use_mfr, false) as use_mfr "
                "from product_kit_parts k left join supplier_items si on si.id = k.supplier_item_id "
                "left join manual_catalog_items mi on mi.id = k.manual_item_id where k.product_id = :k"
            ),
            {"k": kit_id},
        ).all()
    }
    out = []
    dist = dist_counts_of_parts(db, kit_id)
    for ln in lines:
        mfr = nums[ln.id].mfr if ln.id in nums else None
        lead = ln.part_number
        # The distributor SKU leads. The manufacturer number leads only when the piece's Manufacturer # box is ticked, or the label is
        # really written with it. A label that has neither number (an older or different one) leaves the SKU in front.
        if mfr and (nums[ln.id].use_mfr or (norm(ln.part_number) not in in_label and norm(mfr) in in_label)):
            lead = mfr
        stock = stock_products_for_kit_part(db, ln.id)
        info = db.execute(
            text(f"select id, sku_display as sku, title, bin_location, {available_sql('p')} as available from products p where p.id = any(cast(:i as bigint[])) order by sku_display"),
            {"i": stock},
        ).all()
        stock_out = []
        wh = warehouse_counts(db, [r.id for r in info])
        for r in info:
            alts = [
                {"id": a.id, "product_id": a.product_id, "sku": a.sku, "title": a.title, "qty_ratio": float(a.qty_ratio), "pieces_per_unit": _piece_qty(db, a.product_id), "quantity_on_hand": int(a.available or 0)}
                for a in alternatives_of(db, r.id)
                if abs(float(a.qty_ratio) - 1.0) <= 1e-9
            ]
            stock_out.append({"id": r.id, "sku": r.sku, "title": r.title, "quantity_on_hand": int(r.available or 0), "bin_location": r.bin_location, "wh": wh.get(r.id), "alternatives": alts})
        out.append({"kit_part_id": ln.id, "part_number": ln.part_number, "dist_sku": ln.part_number, "mfr_number": mfr, "lead_number": lead, "quantity": int(ln.quantity or 1), "dist": dist.get(ln.id), "stock": stock_out})
    return {"kit_id": kit_id, "is_kit": True, "parts": out}


class AltIn(BaseModel):
    product_a: int
    product_b: int
    qty_ratio: float = Field(1, gt=0, le=1000)  # units of B used per unit of A


@router.post("")
@needs("inventory.adjust")
def add_alternative(body: AltIn, db: Session = Depends(get_db), user: AuthUser = Depends(current_user)):
    if body.product_a == body.product_b:
        raise HTTPException(400, "A part can't be its own alternative.")
    if body.qty_ratio != 1:
        raise HTTPException(400, "An alternative must be a straight 1-for-1 swap (one alternative unit for one original unit).")
    for pid in (body.product_a, body.product_b):
        if not _is_single(db, pid):
            raise HTTPException(400, "Alternatives are set between single-part products, not kits.")
    exists = db.execute(
        text("select 1 from part_alternatives where (product_a = :a and product_b = :b) or (product_a = :b and product_b = :a)"),
        {"a": body.product_a, "b": body.product_b},
    ).first()
    if exists:
        raise HTTPException(409, "Those two parts are already alternatives.")
    row = db.execute(
        text("insert into part_alternatives (product_a, product_b, qty_ratio, created_by) values (:a, :b, :r, :by) returning id"),
        {"a": body.product_a, "b": body.product_b, "r": body.qty_ratio, "by": user.email},
    ).first()
    db.commit()
    return {"id": row.id}


@router.delete("/{alt_id}")
@needs("inventory.adjust")
def delete_alternative(alt_id: int, db: Session = Depends(get_db)):
    db.execute(text("delete from part_alternatives where id = :i"), {"i": alt_id})
    db.commit()
    return {"ok": True}
