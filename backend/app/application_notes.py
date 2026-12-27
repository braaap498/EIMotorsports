"""
Application notes: a short note on ONE product for ONE vehicle, such as "Front" or "Rear".

Stored in product_fitment.application_note. It is kept per product, not on the vehicle (as the serial number is), because the
same machine can need "Front" for one part and "Rear" for another. The Fitment research paste fills it in.

product_fitment.notes is left alone: the importers write their own internal remarks there.

  GET /admin/products/{id}/application-notes          the read-only box on the product screen
  GET /store/fitment/product/{slug}/application-note  what the store's product page shows
"""
import logging
from typing import Optional

from fastapi import APIRouter, Depends
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.auth import needs, require_route_access
from app.database import get_db
from app.fitment_sub import family_sql

log = logging.getLogger(__name__)

admin_router = APIRouter(tags=["admin"], dependencies=[Depends(require_route_access)])
store_router = APIRouter(prefix="/store/fitment", tags=["store"])

def ensure_columns() -> None:
    """Add product_fitment.application_note if it is missing. Called once at startup."""
    from app.database import get_db as _get_db

    gen = _get_db()
    db = next(gen)
    try:
        db.execute(text("alter table product_fitment add column if not exists application_note text"))
        db.commit()
    except Exception:
        db.rollback()
        log.exception("could not add product_fitment.application_note")
    finally:
        gen.close()


def group_notes(rows) -> list[dict]:
    """[{vehicle, note, years}] from rows carrying make, model, year, note. Rows with no note are left out."""
    grouped: dict[tuple, set] = {}
    for r in rows:
        if (r.note or "").strip():
            grouped.setdefault((f"{r.make} {r.model}", r.note.strip()), set()).add(r.year)
    return [{"vehicle": k[0], "note": k[1], "years": sorted(v)} for k, v in grouped.items()]


@admin_router.get("/products/{product_id}/application-notes")
@needs("products.view", "fitment.view")
def product_notes(product_id: int, db: Session = Depends(get_db)):
    """The read-only box under the description on the product screen."""
    rows = db.execute(
        text(
            "select mk.name as make, vm.name as model, v.year, pf.application_note as note "
            "from product_fitment pf "
            "join vehicles v on v.id = pf.vehicle_id "
            "join vehicle_models vm on vm.id = v.model_id "
            "join vehicle_makes mk on mk.id = vm.make_id "
            "where pf.product_id = :p order by mk.name, vm.name, v.year"
        ),
        {"p": product_id},
    ).all()
    return {"notes": group_notes(rows)}


@store_router.get("/product/{slug}/application-note")
def application_note(slug: str, model_id: Optional[int] = None, year: Optional[int] = None, db: Session = Depends(get_db)):
    """show=False: the part has no vehicle fitment, so the page says nothing. searched=False: no model was chosen."""
    p = db.execute(
        text("select p.id from products p where p.slug = :s and p.is_published = true and not p.fitment_exempt "
             "and exists (select 1 from product_fitment pf where pf.product_id = p.id)"),
        {"s": slug},
    ).first()
    if not p:
        return {"show": False, "searched": False, "notes": []}
    if not model_id:
        return {"show": True, "searched": False, "notes": []}
    rows = db.execute(
        text(
            "select v.model_id, mk.name as make, vm.name as model, v.year, pf.application_note as note "
            "from product_fitment pf "
            "join vehicles v on v.id = pf.vehicle_id "
            "join vehicle_models vm on vm.id = v.model_id "
            "join vehicle_makes mk on mk.id = vm.make_id "
            f"where pf.product_id = :p and v.model_id in {family_sql()} "
            "and (cast(:year as int) is null or v.year = cast(:year as int)) "
            "order by mk.name, vm.name, v.year"
        ),
        {"p": p.id, "model_id": model_id, "year": year},
    ).all()
    # The chosen model's own rows win: a sibling submodel's note may say something else. Family rows only when it has none.
    rows = [r for r in rows if r.model_id == model_id] or rows
    return {"show": True, "searched": True, "notes": group_notes(rows)}
