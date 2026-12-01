"""
Approved ALTERNATIVE parts for kit pieces.

An alternative is a pair of SINGLE-part products (the ones that hold stock) that fit the same machine, so either can stand in for the other
in every kit that uses the part. The pair is stored once and works both ways. qty_ratio = units of B used per unit of A.

  - Kit availability adds the alternatives' free stock (see stock.kit_shelf_sql), so a kit whose original piece is at 0 can still be listed.
  - When a picker swaps a piece at pick time, the ALTERNATIVE's quantity drops and the original is left unchanged (stock.take_kit_components).
"""
import logging
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.auth import AuthUser, current_user, needs, require_route_access
from app.database import _session_factory, get_db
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


def validate_substitutions(db: Session, kit_id: int, subs: dict) -> None:
    """Raises 400 unless every {kit_part_id: alt_product_id} is a line of this kit and an approved alternative of the product that is that part."""
    for kl, alt in subs.items():
        owner = db.execute(text("select product_id from product_kit_parts where id = :k"), {"k": kl}).scalar()
        if owner != kit_id:
            raise HTTPException(400, "A part to replace is not a piece of that kit.")
        ok = any(
            db.execute(
                text("select 1 from part_alternatives where (product_a = :a and product_b = :b) or (product_a = :b and product_b = :a)"),
                {"a": orig, "b": alt},
            ).first()
            for orig in stock_products_for_kit_part(db, kl)
        )
        if not ok:
            raise HTTPException(400, "That part is not an approved alternative for this kit piece.")


@router.get("")
@needs("inventory.ship")
def list_for_product(product_id: int = Query(...), db: Session = Depends(get_db)):
    return {"items": [dict(r._mapping) for r in alternatives_of(db, product_id)]}


@router.get("/by-kit/{kit_id}")
@needs("inventory.ship")
def by_kit(kit_id: int, db: Session = Depends(get_db)):
    """Each piece of a kit with its stock product(s) and their alternatives, for the pick screen and the setup screen."""
    lines = db.execute(
        text("select id, part_number, quantity from product_kit_parts where product_id = :k order by sort_order, id"), {"k": kit_id}
    ).all()
    out = []
    for ln in lines:
        stock = stock_products_for_kit_part(db, ln.id)
        info = db.execute(
            text(f"select id, sku_display as sku, title, {available_sql('p')} as available from products p where p.id = any(cast(:i as bigint[]))"),
            {"i": stock},
        ).all()
        alts: dict = {}
        for pid in stock:
            for a in alternatives_of(db, pid):
                alts[a.product_id] = dict(a._mapping)
        out.append(
            {
                "kit_part_id": ln.id, "part_number": ln.part_number, "quantity": ln.quantity,
                "stock_products": [dict(r._mapping) for r in info], "alternatives": list(alts.values()),
            }
        )
    return {"kit_id": kit_id, "pieces": out}


class AltIn(BaseModel):
    product_a: int
    product_b: int
    qty_ratio: float = Field(1, gt=0, le=1000)  # units of B used per unit of A


@router.post("")
@needs("inventory.adjust")
def add_alternative(body: AltIn, db: Session = Depends(get_db), user: AuthUser = Depends(current_user)):
    if body.product_a == body.product_b:
        raise HTTPException(400, "A part can't be its own alternative.")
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
