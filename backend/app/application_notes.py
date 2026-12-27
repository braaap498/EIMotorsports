"""
Application notes: a short note on ONE product for ONE vehicle, such as "Front" or "Rear".

Stored in product_fitment.application_note. It lives on the product-to-vehicle link, not on the vehicle (as the serial number
does), because the same machine can need "Front" for one part and "Rear" for another.

product_fitment.notes is left alone: the importers write their own internal remarks there.

  PUT  /admin/products/{id}/application-notes         set or clear the note on chosen vehicles
  POST /admin/products/{id}/application-notes/paste   read a pasted fitment list with "Application: ..." lines
  GET  /store/fitment/product/{slug}/application-note  what the product page shows
"""
import logging
import re
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.admin_catalog import finish
from app.auth import needs, require_route_access
from app.database import get_db
from app.fitment_sub import family_sql

log = logging.getLogger(__name__)

admin_router = APIRouter(tags=["admin"], dependencies=[Depends(require_route_access)])
store_router = APIRouter(prefix="/store/fitment", tags=["store"])

MAX_NOTE = 200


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


def _clean(note: Optional[str]) -> Optional[str]:
    return " ".join((note or "").split())[:MAX_NOTE] or None


def _nk(s: Optional[str]) -> str:
    return re.sub(r"[^A-Z0-9]", "", (s or "").upper())


_YEAR = re.compile(r"^(19|20)\d{2}$")
_NOTE = re.compile(r"^application(?:\s+note)?\s*:\s*(.*)$", re.I)


def parse_paste(raw: str, makes: set[str]) -> tuple[list[dict], list[str]]:
    """The format: a make line, a year line, then model lines, each optionally followed by "Application: ...".
    `makes` holds the known makes as _nk() keys. Returns ([{make, year, model, notes[]}], warnings)."""
    entries: dict[tuple, dict] = {}
    warnings: list[str] = []
    make: Optional[str] = None
    year: Optional[int] = None
    last: Optional[dict] = None
    for line in (" ".join(x.split()) for x in raw.splitlines()):
        if not line:
            continue
        m = _NOTE.match(line)
        if m:
            note = _clean(m.group(1))
            if last is None:
                warnings.append(f'"{line}" has no model line above it.')
            elif note and note not in last["notes"]:
                last["notes"].append(note)
        elif _YEAR.match(line):
            year, last = int(line), None
        elif _nk(line) in makes:
            make, year, last = line, None, None
        elif make is None or year is None:
            warnings.append(f'"{line}" was skipped: it needs a make line and a year line above it.')
            last = None
        else:
            last = entries.setdefault((_nk(make), year, _nk(line)), {"make": make, "year": year, "model": line, "notes": []})
    return list(entries.values()), warnings


class NotesIn(BaseModel):
    vehicle_ids: list[int] = Field(..., min_length=1)
    note: str = Field("", max_length=MAX_NOTE)


@admin_router.put("/products/{product_id}/application-notes")
@needs("fitment.add")
def set_notes(product_id: int, body: NotesIn, db: Session = Depends(get_db)):
    n = db.execute(
        text("update product_fitment set application_note = :n where product_id = :p and vehicle_id = any(cast(:v as bigint[]))"),
        {"n": _clean(body.note), "p": product_id, "v": body.vehicle_ids},
    ).rowcount
    db.commit()
    return {"updated": n}


class PasteIn(BaseModel):
    text: str = Field(..., max_length=100_000)
    apply: bool = False  # False = only report what would happen


@admin_router.post("/products/{product_id}/application-notes/paste")
@needs("fitment.add")
def paste_notes(product_id: int, body: PasteIn, db: Session = Depends(get_db)):
    """Put the pasted notes on this product. A listed model year the product does not have yet is added to its fitment,
    but only when the fitment tool already has it: no makes, models or years are ever created here."""
    if not db.execute(text("select 1 from products where id = :p"), {"p": product_id}).first():
        raise HTTPException(404, "Product not found")
    makes = {_nk(r.name): r.id for r in db.execute(text("select id, name from vehicle_makes")).all()}
    entries, warnings = parse_paste(body.text, set(makes))
    if not entries:
        raise HTTPException(422, "No models found. Put the make on its own line, then a year, then each model with its Application line.")

    linked = {r.vehicle_id for r in db.execute(text("select vehicle_id from product_fitment where product_id = :p"), {"p": product_id})}
    lookup: dict[int, dict] = {}  # make_id -> {(year, name key): [vehicle rows]}
    updates: dict[int, Optional[str]] = {}  # vehicle_id -> note
    missing: list[str] = []
    noted = 0
    for e in entries:
        make_id = makes[_nk(e["make"])]
        if make_id not in lookup:
            table: dict = {}
            for r in db.execute(
                text("select v.id, v.year, v.submodel, m.name from vehicles v join vehicle_models m on m.id = v.model_id where m.make_id = :m"),
                {"m": make_id},
            ):
                table.setdefault((r.year, _nk(r.name)), []).append(r)
                if r.submodel:
                    table.setdefault((r.year, _nk(r.name + r.submodel)), []).append(r)
            lookup[make_id] = table
        rows = lookup[make_id].get((e["year"], _nk(e["model"])), [])
        if not rows:
            missing.append(f'{e["year"]} {e["make"]} {e["model"]}')
            continue
        # the rows already on the product; otherwise the plain model year (or every row, if all are submodels)
        use = [r for r in rows if r.id in linked] or [r for r in rows if not r.submodel] or rows
        note = _clean(" / ".join(e["notes"]))
        noted += bool(note)
        for r in use:
            updates[r.id] = note or updates.get(r.id)

    to_add = [v for v in updates if v not in linked]
    if body.apply:
        for vehicle_id in to_add:
            db.execute(
                text("insert into product_fitment (product_id, vehicle_id, source) select :p, :v, 'admin' "
                     "where not exists (select 1 from product_fitment where product_id = :p and vehicle_id = :v)"),
                {"p": product_id, "v": vehicle_id},
            )
        for vehicle_id, note in updates.items():
            if note:  # a model listed without an Application line keeps whatever note it has
                db.execute(
                    text("update product_fitment set application_note = :n where product_id = :p and vehicle_id = :v"),
                    {"n": note, "p": product_id, "v": vehicle_id},
                )
        finish(db, refresh=bool(to_add))
    return {"applied": body.apply, "notes": noted, "added": len(to_add), "missing": missing, "warnings": warnings}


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
    grouped: dict[tuple, set] = {}
    for r in rows:
        if (r.note or "").strip():
            grouped.setdefault((f"{r.make} {r.model}", r.note.strip()), set()).add(r.year)
    return {
        "show": True,
        "searched": True,
        "notes": [{"vehicle": k[0], "note": k[1], "years": sorted(v)} for k, v in grouped.items()],
    }
