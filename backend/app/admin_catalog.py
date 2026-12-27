"""
Admin back-office: vehicle fitment (types, makes, models, years) and products.
Mounted at /admin/* via admin_router in main.py.

Access: routes are admin/owner-only unless they carry a @needs(...) marker
(app/auth.py), in which case employees holding one of those permissions
(app/permissions.py) may use them too. Reads of the vehicle lists are open to
anyone who can view products or fitment; everything that changes vehicle
types, makes, models or years stays admin-only.

Notes on how the data is shaped:
  * There is no "years" table. A year exists for a model when a row exists in
    `vehicles` (model_id, year). "Adding a year" means adding vehicles rows.
  * product_fitment links a product to a vehicles row (one machine, one year).
  * A product with is_universal = true fits everything and needs no
    product_fitment rows.
  * The public selector reads `fitment_catalog`. If that is a materialized view
    it is refreshed after every change here; if it is a plain view nothing is
    needed.
"""
import logging
import re
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.orm import Session

from app.auth import AuthUser, current_user, has_perm, needs, require_admin, require_route_access
from app.database import get_db
from app.images import thumb_url
from app.permissions import FIELD_PERMS, label_for
from app.kits import KitPartIn, catalog_photos_for_product, mpn_locked, parts_mpn, replace_parts, start_photo_downloads
from app.part_types import canonical_part_type
from app.skus import PLACEHOLDER_SKU, SKU_PREFIX, clean_ebay_item_id, shelf_code_for
from app.sanitize import clean_description
from app.stock import shelf_sql, total_sql

# No prefix here: main.py mounts this inside admin_router, which supplies
# "/admin" and the staff check. require_route_access then makes each route
# admin-only unless it is marked with @needs(...).
router = APIRouter(tags=["admin"], dependencies=[Depends(require_route_access)])
log = logging.getLogger(__name__)

# Who may read the vehicle / category lists (the product and fitment screens need them).
READ_LISTS = ("products.view", "fitment.view")


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------
def slugify(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")


def like(q: Optional[str]) -> Optional[str]:
    q = (q or "").strip()
    return f"%{q}%" if q else None


def finish(db: Session, refresh: bool = False) -> None:
    """Commit, refreshing fitment_catalog first when it is a materialized view."""
    if refresh:
        is_matview = db.execute(
            text(
                "select 1 from pg_matviews "
                "where schemaname = 'public' and matviewname = 'fitment_catalog'"
            )
        ).first()
        if is_matview:
            db.execute(text("refresh materialized view fitment_catalog"))
    db.commit()


def conflict(db: Session, detail: str):
    db.rollback()
    raise HTTPException(status_code=409, detail=detail)


# --------------------------------------------------------------------------
# vehicle types
# --------------------------------------------------------------------------
class NameIn(BaseModel):
    name: str
    slug: Optional[str] = None


@router.get("/vehicle-types")
@needs(*READ_LISTS)
def list_types(db: Session = Depends(get_db)):
    rows = db.execute(
        text(
            "select vt.id, vt.name, vt.slug, "
            "(select count(*) from vehicle_models vm where vm.vehicle_type_id = vt.id) as models "
            "from vehicle_types vt order by vt.name"
        )
    ).all()
    return [dict(r._mapping) for r in rows]


@router.post("/vehicle-types", status_code=201)
def create_type(body: NameIn, db: Session = Depends(get_db)):
    try:
        row = db.execute(
            text("insert into vehicle_types (name, slug) values (:n, :s) returning id, name, slug"),
            {"n": body.name.strip(), "s": body.slug or slugify(body.name)},
        ).first()
    except IntegrityError:
        conflict(db, "A type with that name or slug already exists")
    finish(db)
    return dict(row._mapping)


@router.patch("/vehicle-types/{type_id}")
def update_type(type_id: int, body: NameIn, db: Session = Depends(get_db)):
    try:
        row = db.execute(
            text(
                "update vehicle_types set name = :n, slug = coalesce(cast(:s as text), slug) "
                "where id = :id returning id, name, slug"
            ),
            # Slug only changes when sent explicitly; a rename keeps the old slug.
            {"n": body.name.strip(), "s": body.slug or None, "id": type_id},
        ).first()
    except IntegrityError:
        conflict(db, "A type with that name or slug already exists")
    if not row:
        raise HTTPException(404, "Type not found")
    finish(db, refresh=True)
    return dict(row._mapping)


@router.delete("/vehicle-types/{type_id}", status_code=204)
def delete_type(type_id: int, db: Session = Depends(get_db)):
    used = db.execute(
        text("select count(*) from vehicle_models where vehicle_type_id = :id"), {"id": type_id}
    ).scalar()
    if used:
        conflict(db, f"{used} models use this type; reassign them first")
    db.execute(text("delete from vehicle_types where id = :id"), {"id": type_id})
    finish(db)


# --------------------------------------------------------------------------
# makes
# --------------------------------------------------------------------------
@router.get("/makes")
@needs(*READ_LISTS)
def list_makes(q: Optional[str] = None, db: Session = Depends(get_db)):
    rows = db.execute(
        text(
            "select mk.id, mk.name, mk.slug, "
            "(select count(*) from vehicle_models vm where vm.make_id = mk.id) as models "
            "from vehicle_makes mk "
            "where cast(:like as text) is null or mk.name ilike cast(:like as text) "
            "order by mk.name"
        ),
        {"like": like(q)},
    ).all()
    return [dict(r._mapping) for r in rows]


@router.post("/makes", status_code=201)
def create_make(body: NameIn, db: Session = Depends(get_db)):
    try:
        row = db.execute(
            text("insert into vehicle_makes (name, slug) values (:n, :s) returning id, name, slug"),
            {"n": body.name.strip(), "s": body.slug or slugify(body.name)},
        ).first()
    except IntegrityError:
        conflict(db, "A make with that name or slug already exists")
    finish(db)
    return dict(row._mapping)


@router.patch("/makes/{make_id}")
def update_make(make_id: int, body: NameIn, db: Session = Depends(get_db)):
    try:
        row = db.execute(
            text(
                "update vehicle_makes set name = :n, slug = coalesce(cast(:s as text), slug) "
                "where id = :id returning id, name, slug"
            ),
            # Slug only changes when sent explicitly; a rename keeps the old slug.
            {"n": body.name.strip(), "s": body.slug or None, "id": make_id},
        ).first()
    except IntegrityError:
        conflict(db, "A make with that name or slug already exists")
    if not row:
        raise HTTPException(404, "Make not found")
    finish(db, refresh=True)
    return dict(row._mapping)


@router.delete("/makes/{make_id}", status_code=204)
def delete_make(make_id: int, db: Session = Depends(get_db)):
    used = db.execute(
        text("select count(*) from vehicle_models where make_id = :id"), {"id": make_id}
    ).scalar()
    if used:
        conflict(db, f"{used} models belong to this make; move or delete them first")
    db.execute(text("delete from vehicle_makes where id = :id"), {"id": make_id})
    finish(db)


# --------------------------------------------------------------------------
# models
# --------------------------------------------------------------------------
class ModelCreate(BaseModel):
    make_id: int
    vehicle_type_id: int  # required for new models
    name: str
    slug: Optional[str] = None
    year_from: Optional[int] = None
    year_to: Optional[int] = None


class ModelUpdate(BaseModel):
    make_id: Optional[int] = None
    vehicle_type_id: Optional[int] = None
    name: Optional[str] = None
    slug: Optional[str] = None


class MergeIn(BaseModel):
    into_id: int


def _insert_years(db: Session, model_id: int, year_from: int, year_to: int) -> int:
    if year_from > year_to:
        raise HTTPException(400, "year_from must be <= year_to")
    if year_to - year_from > 80:
        raise HTTPException(400, "Year range is too large")
    res = db.execute(
        text(
            "insert into vehicles (model_id, year) "
            "select :m, y from generate_series(cast(:a as int), cast(:b as int)) as y "
            "where not exists (select 1 from vehicles v where v.model_id = :m and v.year = y)"
        ),
        {"m": model_id, "a": year_from, "b": year_to},
    )
    return res.rowcount


@router.get("/models")
@needs(*READ_LISTS)
def list_models(
    make_id: Optional[int] = None,
    type_id: Optional[int] = None,
    untyped: bool = False,
    q: Optional[str] = None,
    model_id: Optional[int] = None,  # one model and its submodels
    limit: int = Query(50, le=200),
    offset: int = 0,
    db: Session = Depends(get_db),
):
    params = {
        "model_id": model_id,
        "make_id": make_id,
        "type_id": type_id,
        "untyped": untyped,
        "like": like(q),
        "limit": limit,
        "offset": offset,
    }
    where = """
        where (cast(:make_id as bigint) is null or vm.make_id = cast(:make_id as bigint))
          and (cast(:type_id as bigint) is null or vm.vehicle_type_id = cast(:type_id as bigint))
          and (not :untyped or vm.vehicle_type_id is null)
          and (cast(:like as text) is null or vm.name ilike cast(:like as text))
          and (cast(:model_id as bigint) is null or vm.id = cast(:model_id as bigint) or vm.parent_model_id = cast(:model_id as bigint))
    """
    total = db.execute(text(f"select count(*) from vehicle_models vm {where}"), params).scalar()
    rows = db.execute(
        text(
            f"""
            select vm.id, vm.name, vm.slug, vm.make_id, mk.name as make,
                   vm.vehicle_type_id, vt.slug as vehicle_type,
                   vm.parent_model_id, vm.ebay_submodel,
                   (select pm.name from vehicle_models pm where pm.id = vm.parent_model_id) as parent_name,
                   (select count(*) from vehicle_models ch where ch.parent_model_id = vm.id) as submodels,
                   (select min(v.year) from vehicles v where v.model_id = vm.id) as year_min,
                   (select max(v.year) from vehicles v where v.model_id = vm.id) as year_max,
                   (select count(distinct pf.product_id)
                      from product_fitment pf join vehicles v on v.id = pf.vehicle_id
                     where v.model_id = vm.id) as products,
                   (select string_agg(x.serial_number, ', ' order by x.year)
                      from (select v.serial_number, min(v.year) as year from vehicles v
                             where v.model_id = vm.id and v.serial_number <> '' group by v.serial_number) x) as serials
            from vehicle_models vm
            join vehicle_makes mk on mk.id = vm.make_id
            left join vehicle_types vt on vt.id = vm.vehicle_type_id
            left join vehicle_models pmo on pmo.id = vm.parent_model_id
            {where}
            order by mk.name,
                     coalesce(pmo.name, vm.name),            -- a submodel sorts under the model it nests under
                     coalesce(vm.parent_model_id, vm.id),    -- two models with the same name stay apart
                     (vm.parent_model_id is not null),       -- the model first, then its submodels
                     vm.name, vm.id
            limit :limit offset :offset
            """
        ),
        params,
    ).all()
    items = [{**dict(r._mapping), "application_notes": []} for r in rows]
    by_id = {m["id"]: m for m in items}
    # application notes belong to a product on a vehicle, so each is listed with the part it is for
    for r in db.execute(
        text(
            "select v.model_id, p.id as product_id, p.sku, p.title, pf.application_note as note, "
            "array_agg(distinct v.year order by v.year) as years "
            "from product_fitment pf join vehicles v on v.id = pf.vehicle_id join products p on p.id = pf.product_id "
            "where v.model_id = any(cast(:ids as bigint[])) and pf.application_note <> '' "
            "group by v.model_id, p.id, p.sku, p.title, pf.application_note order by p.title, p.id, min(v.year)"
        ),
        {"ids": list(by_id)},
    ):
        by_id[r.model_id]["application_notes"].append(
            {"product_id": r.product_id, "sku": r.sku, "title": r.title, "note": r.note, "years": list(r.years)}
        )
    return {"total": total, "items": items}


@router.post("/models", status_code=201)
def create_model(body: ModelCreate, db: Session = Depends(get_db)):
    try:
        row = db.execute(
            text(
                "insert into vehicle_models (make_id, vehicle_type_id, name, slug) "
                "values (:mk, :vt, :n, :s) returning id, name, slug, make_id, vehicle_type_id"
            ),
            {
                "mk": body.make_id,
                "vt": body.vehicle_type_id,
                "n": body.name.strip(),
                "s": body.slug or slugify(body.name),
            },
        ).first()
    except IntegrityError:
        conflict(db, "That model already exists for this make, or the make/type id is invalid")
    added = 0
    if body.year_from is not None and body.year_to is not None:
        added = _insert_years(db, row.id, body.year_from, body.year_to)
    finish(db, refresh=True)
    return {**dict(row._mapping), "years_added": added}


@router.patch("/models/{model_id}")
def update_model(model_id: int, body: ModelUpdate, db: Session = Depends(get_db)):
    fields = body.model_dump(exclude_unset=True)
    if "name" in fields and fields["name"]:
        fields["name"] = fields["name"].strip()
        fields.setdefault("slug", slugify(fields["name"]))
    if not fields:
        raise HTTPException(400, "Nothing to update")
    sets = ", ".join(f"{k} = :{k}" for k in fields)  # keys come from the model, not the client
    try:
        row = db.execute(
            text(f"update vehicle_models set {sets} where id = :id returning id"),
            {**fields, "id": model_id},
        ).first()
    except IntegrityError:
        conflict(db, "That change collides with an existing model, or an id is invalid")
    if not row:
        raise HTTPException(404, "Model not found")
    finish(db, refresh=True)
    return {"id": model_id, "updated": list(fields)}


class ParentIn(BaseModel):
    parent_id: Optional[int] = None             # None makes it a model of its own again
    ebay_submodel: str = Field("", max_length=200)


@router.patch("/models/{model_id}/parent")
def set_parent_model(model_id: int, body: ParentIn, db: Session = Depends(get_db)):
    """Nest a model under another (a submodel), move a submodel to a different model, or make it a model again."""
    one = text("select id, make_id, name, vehicle_type_id, parent_model_id from vehicle_models where id = :i")
    m = db.execute(one, {"i": model_id}).first()
    if not m:
        raise HTTPException(404, "Model not found")
    parent, sub = None, None
    if body.parent_id is not None:
        parent = db.execute(one, {"i": body.parent_id}).first()
        if not parent or parent.id == m.id:
            raise HTTPException(400, "Choose a different model to nest under")
        if parent.make_id != m.make_id:
            conflict(db, "A submodel must have the same make as the model it sits under")
        if parent.parent_model_id is not None:
            conflict(db, f'"{parent.name}" is itself a submodel. Submodels are one level deep, so pick a top-level model.')
        if db.execute(text("select 1 from vehicle_models where parent_model_id = :i limit 1"), {"i": model_id}).first():
            conflict(db, f'"{m.name}" has submodels of its own. Move them first.')
        # blank: the model's name without the parent's in front, e.g. "Outlander 400" under "Outlander" is "400"
        rest = m.name[len(parent.name):].strip() if m.name.lower().startswith(parent.name.lower() + " ") else ""
        sub = " ".join(body.ebay_submodel.split()) or rest or m.name
    db.execute(
        text("update vehicle_models set parent_model_id = :p, ebay_submodel = :e, "
             "vehicle_type_id = coalesce(vehicle_type_id, :t) where id = :i"),
        {"p": body.parent_id, "e": sub, "t": parent.vehicle_type_id if parent else None, "i": model_id},
    )
    finish(db, refresh=True)
    return {"parent_model_id": body.parent_id, "parent_name": parent.name if parent else None, "ebay_submodel": sub}


def _opt_sql(db: Session, sql: str, params: dict, what: str) -> int:
    """One update on a table that may not exist on every install. A failure is logged and never stops the merge."""
    try:
        with db.begin_nested():
            return db.execute(text(sql), params).rowcount or 0
    except Exception:
        log.warning("model merge: skipped %s", what, exc_info=True)
        return 0


def _merge_one(db: Session, src: int, dst: int, remember_names: bool = False) -> dict:
    """Fold model `src` into model `dst` and delete `src`. Does not commit (the caller does, so many merges share one refresh).

    Everything that pointed at `src` ends up on `dst`: its years and, through them, every product's fitment; its submodels;
    eBay name mappings, saved garages, research items and batch drafts. Where both models have the same year (and submodel),
    the products of the `src` year are added to the `dst` year and the `src` year is removed."""
    rows = {
        r.id: r
        for r in db.execute(
            text("select id, make_id, name, vehicle_type_id, parent_model_id from vehicle_models where id in (:a, :b)"),
            {"a": src, "b": dst},
        )
    }
    if src == dst or len(rows) != 2:
        raise HTTPException(404, "Model not found")
    s, d = rows[src], rows[dst]
    if d.parent_model_id == src:
        conflict(db, f'"{d.name}" is a submodel of "{s.name}". Merge in the other direction, or open it and change it first.')
    subs = db.execute(text("select count(*) from vehicle_models where parent_model_id = :s"), {"s": src}).scalar()
    if subs and d.parent_model_id is not None:
        conflict(db, f'"{s.name}" has {subs} submodel(s) and "{d.name}" is itself a submodel (submodels are one level deep). Keep a top-level model instead.')

    products = db.execute(
        text(
            "select count(distinct pf.product_id) from product_fitment pf join vehicles v on v.id = pf.vehicle_id "
            "where v.model_id = :s"
        ),
        {"s": src},
    ).scalar() or 0

    if subs:  # the submodels follow the model that is kept
        db.execute(text("update vehicle_models set parent_model_id = :d where parent_model_id = :s"), {"d": dst, "s": src})

    # Source vehicles whose (year, submodel) already exists on the target.
    dupes = db.execute(
        text(
            "select s.id as src_vehicle, t.id as dst_vehicle "
            "from vehicles s join vehicles t "
            "  on t.model_id = :dst and t.year = s.year "
            " and t.submodel is not distinct from s.submodel "
            "where s.model_id = :src"
        ),
        {"src": src, "dst": dst},
    ).all()
    for dv in dupes:
        db.execute(  # a kept link with no application note takes the other's
            text(
                "update product_fitment k set application_note = o.application_note from product_fitment o "
                "where k.vehicle_id = :dv and o.vehicle_id = :sv and o.product_id = k.product_id "
                "and coalesce(k.application_note, '') = ''"
            ),
            {"sv": dv.src_vehicle, "dv": dv.dst_vehicle},
        )
        db.execute(
            text(
                "insert into product_fitment (product_id, vehicle_id, notes, source, application_note) "
                "select pf.product_id, :dv, pf.notes, pf.source, pf.application_note from product_fitment pf "
                "where pf.vehicle_id = :sv "
                "and not exists (select 1 from product_fitment x "
                "                where x.product_id = pf.product_id and x.vehicle_id = :dv)"
            ),
            {"sv": dv.src_vehicle, "dv": dv.dst_vehicle},
        )
        db.execute(text("delete from product_fitment where vehicle_id = :sv"), {"sv": dv.src_vehicle})
        db.execute(  # the kept model's serial number wins; a blank one takes the other's
            text("update vehicles set serial_number = (select serial_number from vehicles where id = :sv) "
                 "where id = :dv and coalesce(serial_number, '') = ''"),
            {"sv": dv.src_vehicle, "dv": dv.dst_vehicle},
        )
        db.execute(text("delete from vehicles where id = :sv"), {"sv": dv.src_vehicle})

    moved = db.execute(
        text("update vehicles set model_id = :dst where model_id = :src"), {"src": src, "dst": dst}
    ).rowcount

    # Other places that hold a model id. None of these may keep pointing at the model that is about to be deleted.
    p = {"s": src, "d": dst}
    _opt_sql(db, "update fitment_ebay_model_map set model_id = :d where model_id = :s", p, "eBay name map")
    _opt_sql(db, "update fitment_proposal_items set model_id = :d where model_id = :s", p, "research items")
    _opt_sql(
        db,
        "delete from customer_garage g where g.model_id = :s and exists "
        "(select 1 from customer_garage x where x.user_id = g.user_id and x.model_id = :d and x.year = g.year)",
        p,
        "garage duplicates",
    )
    _opt_sql(db, "update customer_garage set model_id = :d where model_id = :s", p, "garage")
    _opt_sql(
        db,
        "update ebay_listing_copies set data = jsonb_set(data, '{machine_model_id}', to_jsonb(cast(:d as bigint))) "
        "where data->>'machine_model_id' = cast(:s as text)",
        p,
        "batch drafts (machine)",
    )
    _opt_sql(
        db,
        "update ebay_listing_copies c set data = jsonb_set(c.data, '{machine_model_ids}', ("
        " select coalesce(jsonb_agg(distinct case when e.v = cast(:s as text) then cast(:d as bigint) else cast(e.v as bigint) end), cast('[]' as jsonb))"
        " from jsonb_array_elements_text(c.data->'machine_model_ids') as e(v))) "
        "where jsonb_typeof(c.data->'machine_model_ids') = 'array' "
        "and exists (select 1 from jsonb_array_elements_text(c.data->'machine_model_ids') x where x = cast(:s as text))",
        p,
        "batch drafts (machines)",
    )
    if remember_names:  # so an eBay import that still says the old name lands on the kept model instead of making it again
        _opt_sql(
            db,
            "insert into fitment_ebay_model_map (make_key, model_key, make_name, model_name, model_id, skip, create_new) "
            "select fitment_key(mk.name), fitment_key(cast(:n as text)), mk.name, :n, :d, false, false "
            "from vehicle_makes mk where mk.id = :mk "
            "on conflict (make_key, model_key) do nothing",
            {"n": s.name, "d": dst, "mk": s.make_id},
            "old name",
        )
    if d.vehicle_type_id is None and s.vehicle_type_id is not None:
        db.execute(text("update vehicle_models set vehicle_type_id = :t where id = :d"), {"t": s.vehicle_type_id, "d": dst})

    try:
        with db.begin_nested():
            db.execute(text("delete from vehicle_models where id = :src"), {"src": src})
    except IntegrityError:
        conflict(db, f'Something else in the database still points at "{s.name}", so it could not be deleted. Nothing was changed.')
    return {"merged": src, "name": s.name, "products": int(products), "years_combined": len(dupes), "years_moved": moved, "submodels_moved": int(subs)}


@router.post("/models/{model_id}/merge")
def merge_model(model_id: int, body: MergeIn, db: Session = Depends(get_db)):
    """Fold one model into another (e.g. an eBay-spelled duplicate)."""
    if model_id == body.into_id:
        raise HTTPException(400, "Cannot merge a model into itself")
    r = _merge_one(db, model_id, body.into_id)
    finish(db, refresh=True)
    return {"merged_into": body.into_id, "years_combined": r["years_combined"], "years_moved": r["years_moved"], "products_moved": r["products"]}


class MergeManyIn(BaseModel):
    into_id: int
    from_ids: list[int] = Field(min_length=1, max_length=100)
    remember_names: bool = True


@router.post("/models/merge-many")
def merge_many_models(body: MergeManyIn, db: Session = Depends(get_db)):
    """Fold several models into the one to keep, in one go (all or nothing). Used by the duplicate finder."""
    ids = list(dict.fromkeys(body.from_ids))
    if body.into_id in ids:
        raise HTTPException(400, "The model to keep cannot also be merged away")
    found = db.execute(
        text("select id, make_id from vehicle_models where id = any(cast(:ids as bigint[]))"),
        {"ids": ids + [body.into_id]},
    ).all()
    if len(found) != len(ids) + 1:
        raise HTTPException(404, "One of the models no longer exists. Reload the list and try again.")
    if len({r.make_id for r in found}) != 1:
        raise HTTPException(409, "These models belong to different makes, so they are not merged here.")
    try:
        results = [_merge_one(db, sid, body.into_id, body.remember_names) for sid in ids]
    except HTTPException:
        db.rollback()  # all or nothing
        raise
    finish(db, refresh=True)
    return {
        "merged_into": body.into_id,
        "merged": len(results),
        "products": sum(r["products"] for r in results),
        "years_combined": sum(r["years_combined"] for r in results),
        "years_moved": sum(r["years_moved"] for r in results),
        "details": results,
    }


def _name_keys(name: str) -> tuple[str, str]:
    """(strict, loose). Strict ignores case, spaces and punctuation. Loose also drops one letter stuck to a number,
    so '550F Fan' and '550 Fan' meet. Loose matches are only suggestions."""
    low = re.sub(r"[^a-z0-9]+", " ", (name or "").lower()).strip()
    return low.replace(" ", ""), re.sub(r"(?<=\d)[a-z]\b", "", low).replace(" ", "")


@router.get("/models/duplicates")
def model_duplicates(db: Session = Depends(get_db)):
    """Groups of models of the same make whose names look like the same machine. Read-only; nothing is changed here."""
    rows = db.execute(
        text(
            """
            select vm.id, vm.name, vm.slug, vm.make_id, mk.name as make,
                   vm.vehicle_type_id, vt.slug as vehicle_type,
                   vm.parent_model_id, vm.ebay_submodel, pmo.name as parent_name,
                   coalesce(sc.n, 0) as submodels, yr.ymin as year_min, yr.ymax as year_max,
                   coalesce(pc.n, 0) as products
            from vehicle_models vm
            join vehicle_makes mk on mk.id = vm.make_id
            left join vehicle_types vt on vt.id = vm.vehicle_type_id
            left join vehicle_models pmo on pmo.id = vm.parent_model_id
            left join (select parent_model_id as id, count(*) as n from vehicle_models
                        where parent_model_id is not null group by parent_model_id) sc on sc.id = vm.id
            left join (select model_id, min(year) as ymin, max(year) as ymax from vehicles group by model_id) yr
                   on yr.model_id = vm.id
            left join (select v.model_id, count(distinct pf.product_id) as n
                         from product_fitment pf join vehicles v on v.id = pf.vehicle_id
                        group by v.model_id) pc on pc.model_id = vm.id
            """
        )
    ).all()
    buckets: dict[tuple[int, str], list] = {}
    for r in rows:
        strict, loose = _name_keys(r.name)
        if loose:
            buckets.setdefault((r.make_id, loose), []).append((r, strict))
    groups = []
    for (_, _loose), members in buckets.items():
        if len(members) < 2:
            continue
        ids = {m[0].id for m in members}
        # A model and its own submodel are meant to be separate rows, so they are not duplicates of each other.
        members = [m for m in members if not (m[0].parent_model_id in ids)]
        if len(members) < 2:
            continue
        same = len({m[1] for m in members}) == 1
        ms = [dict(m[0]._mapping) for m in members]
        ms.sort(key=lambda x: (-int(x["products"]), -(int(x["year_max"] or 0) - int(x["year_min"] or 0)), x["id"]))
        groups.append(
            {
                "key": "-".join(str(i) for i in sorted(x["id"] for x in ms)),
                "reason": "same" if same else "similar",
                "note": (
                    "Same name apart from capital letters, spaces or dashes."
                    if same
                    else "Names differ only by spacing, dashes or a letter stuck to a number (for example 550 and 550F)."
                ),
                "make": ms[0]["make"],
                "keep_id": ms[0]["id"],
                "models": ms,
            }
        )
    groups.sort(key=lambda g: (g["reason"] != "same", g["make"], g["models"][0]["name"].lower()))
    return {"total": len(groups), "groups": groups}


@router.delete("/models/{model_id}", status_code=204)
def delete_model(model_id: int, db: Session = Depends(get_db)):
    subs = db.execute(text("select count(*) from vehicle_models where parent_model_id = :id"), {"id": model_id}).scalar()
    if subs:
        conflict(db, f"This model has {subs} submodel(s) under it; merge or delete those first")
    used = db.execute(
        text(
            "select count(*) from product_fitment pf join vehicles v on v.id = pf.vehicle_id "
            "where v.model_id = :id"
        ),
        {"id": model_id},
    ).scalar()
    if used:
        conflict(db, f"{used} product fitment rows use this model; merge it into another model instead")
    db.execute(text("delete from vehicles where model_id = :id"), {"id": model_id})
    db.execute(text("delete from vehicle_models where id = :id"), {"id": model_id})
    finish(db, refresh=True)


# --------------------------------------------------------------------------
# years (per model)
# --------------------------------------------------------------------------
class YearRange(BaseModel):
    year_from: int
    year_to: int


@router.get("/years")
@needs(*READ_LISTS)
def list_years(db: Session = Depends(get_db)):
    rows = db.execute(
        text(
            "select year, count(distinct model_id) as models from vehicles "
            "group by year order by year desc"
        )
    ).all()
    return [dict(r._mapping) for r in rows]


@router.get("/models/{model_id}/years")
@needs(*READ_LISTS)
def model_years(model_id: int, db: Session = Depends(get_db)):
    rows = db.execute(
        text(
            "select v.id as vehicle_id, v.year, v.submodel, v.serial_number, "
            "(select count(*) from product_fitment pf where pf.vehicle_id = v.id) as products "
            "from vehicles v where v.model_id = :id order by v.year desc"
        ),
        {"id": model_id},
    ).all()
    return [dict(r._mapping) for r in rows]


# --------------------------------------------------------------------------
# products on a model: see them, and move them to another model (consolidating a duplicate)
# --------------------------------------------------------------------------
_MODEL_PRODUCTS_WHERE = """
    from products p
    where exists (select 1 from product_fitment pf join vehicles v on v.id = pf.vehicle_id
                   where pf.product_id = p.id and v.model_id = :m)
      and (cast(:like as text) is null
           or p.title ilike cast(:like as text)
           or p.ebay_item_id ilike cast(:like as text)
           or p.sku ilike cast(:like as text)
           or p.manufacturer_part_number ilike cast(:like as text)
           or p.custom_label_sku ilike cast(:like as text))
"""


def _model_or_404(db: Session, model_id: int) -> None:
    if not db.execute(text("select 1 from vehicle_models where id = :i"), {"i": model_id}).first():
        raise HTTPException(404, "Model not found")


@router.get("/models/{model_id}/products")
@needs(*READ_LISTS)
def model_products(
    model_id: int,
    q: Optional[str] = None,
    limit: int = Query(50, le=200),
    offset: int = 0,
    db: Session = Depends(get_db),
):
    """Every product that fits this model, with the years it fits on this model."""
    _model_or_404(db, model_id)
    params = {"m": model_id, "like": like(q), "limit": limit, "offset": offset}
    total = db.execute(text(f"select count(*) {_MODEL_PRODUCTS_WHERE}"), params).scalar()
    rows = db.execute(
        text(
            f"""
            select p.id, p.sku, p.custom_label_sku, p.ebay_item_id, p.title,
                   (select coalesce(array_agg(distinct v.year order by v.year), '{{}}')
                      from product_fitment pf join vehicles v on v.id = pf.vehicle_id
                     where pf.product_id = p.id and v.model_id = :m) as years,
                   (select count(distinct v.model_id)
                      from product_fitment pf join vehicles v on v.id = pf.vehicle_id
                     where pf.product_id = p.id and v.model_id <> :m) as other_models
            {_MODEL_PRODUCTS_WHERE}
            order by p.title, p.id
            limit :limit offset :offset
            """
        ),
        params,
    ).all()
    return {"total": total, "items": [dict(r._mapping) for r in rows]}


class MoveProducts(BaseModel):
    to_model_id: int
    product_ids: list[int] = Field(default_factory=list, max_length=2000)
    all_matching: bool = False  # every product on the model that matches `q` (or all of them when q is empty)
    q: Optional[str] = None


@router.post("/models/{model_id}/products/move")
def move_model_products(model_id: int, body: MoveProducts, db: Session = Depends(get_db)):
    """Move products from this model to another, year for year: a product that fit 2008 here now fits 2008 on the target.
    A year the target does not have yet is added to it. The products stop fitting this model, so once it is empty it can be
    deleted. Nothing else about the products changes. All or nothing: if anything fails, nothing is moved."""
    src, dst = model_id, body.to_model_id
    if src == dst:
        raise HTTPException(400, "Choose a different model to move them to")
    _model_or_404(db, src)
    _model_or_404(db, dst)
    if body.all_matching:
        ids = [
            r[0]
            for r in db.execute(
                text(f"select p.id {_MODEL_PRODUCTS_WHERE}"), {"m": src, "like": like(body.q)}
            ).all()
        ]
    else:
        ids = sorted({int(i) for i in body.product_ids})
    if not ids:
        raise HTTPException(400, "Choose at least one product to move")
    prm = {"src": src, "dst": dst, "ids": ids}
    try:
        on_src = db.execute(
            text(
                "select count(distinct pf.product_id) from product_fitment pf join vehicles sv on sv.id = pf.vehicle_id "
                "where sv.model_id = :src and pf.product_id = any(cast(:ids as bigint[]))"
            ),
            prm,
        ).scalar()
        # 1. years the products use here that the target does not have yet
        years_added = db.execute(
            text(
                "insert into vehicles (model_id, year, submodel) "
                "select distinct :dst, sv.year, sv.submodel "
                "from product_fitment pf join vehicles sv on sv.id = pf.vehicle_id "
                "where sv.model_id = :src and pf.product_id = any(cast(:ids as bigint[])) "
                "and not exists (select 1 from vehicles t where t.model_id = :dst and t.year = sv.year "
                "                and t.submodel is not distinct from sv.submodel)"
            ),
            prm,
        ).rowcount
        # 2. the same years on the target
        db.execute(
            text(
                """
                with src as (
                  select pf.product_id, pf.notes, pf.source, pf.application_note,
                         (select min(t.id) from vehicles t
                           where t.model_id = :dst and t.year = sv.year and t.submodel is not distinct from sv.submodel) as tv
                  from product_fitment pf join vehicles sv on sv.id = pf.vehicle_id
                  where sv.model_id = :src and pf.product_id = any(cast(:ids as bigint[]))
                )
                insert into product_fitment (product_id, vehicle_id, notes, source, application_note)
                select distinct on (s.product_id, s.tv) s.product_id, s.tv, s.notes, s.source, s.application_note
                from src s
                where s.tv is not null
                  and not exists (select 1 from product_fitment x where x.product_id = s.product_id and x.vehicle_id = s.tv)
                """
            ),
            prm,
        )
        # 2b. links the target already had, with no note, take the note from the source
        db.execute(
            text(
                "update product_fitment k set application_note = o.application_note "
                "from product_fitment o, vehicles sv, vehicles t "
                "where o.vehicle_id = sv.id and sv.model_id = :src and k.vehicle_id = t.id and t.model_id = :dst "
                "and t.year = sv.year and t.submodel is not distinct from sv.submodel and k.product_id = o.product_id "
                "and o.product_id = any(cast(:ids as bigint[])) and coalesce(k.application_note, '') = ''"
            ),
            prm,
        )
        # 3. they no longer fit the source model
        removed = db.execute(
            text(
                "delete from product_fitment where product_id = any(cast(:ids as bigint[])) "
                "and vehicle_id in (select id from vehicles where model_id = :src)"
            ),
            prm,
        ).rowcount
        remaining = db.execute(
            text(
                "select count(distinct pf.product_id) from product_fitment pf join vehicles v on v.id = pf.vehicle_id "
                "where v.model_id = :src"
            ),
            prm,
        ).scalar()
    except IntegrityError:
        conflict(db, "Could not move them (a fitment row collides). Nothing was changed.")
    finish(db, refresh=True)
    return {"moved_products": int(on_src or 0), "years_added": int(years_added or 0), "fitment_rows": int(removed or 0), "remaining": int(remaining or 0)}


@router.post("/models/{model_id}/years", status_code=201)
def add_model_years(model_id: int, body: YearRange, db: Session = Depends(get_db)):
    added = _insert_years(db, model_id, body.year_from, body.year_to)
    finish(db, refresh=True)
    return {"years_added": added}


class SerialIn(BaseModel):
    serial_number: str = Field("", max_length=40)


@router.patch("/models/{model_id}/years/{year}")
def set_serial_number(model_id: int, year: int, body: SerialIn, db: Session = Depends(get_db)):
    """The serial number of one model-year, typed by hand. Empty clears it."""
    value = body.serial_number.strip().upper() or None
    n = db.execute(text("update vehicles set serial_number = :s where model_id = :m and year = :y"),
                   {"s": value, "m": model_id, "y": year}).rowcount
    if not n:
        raise HTTPException(404, "That model-year no longer exists")
    finish(db)
    return {"serial_number": value}


@router.delete("/models/{model_id}/years/{year}", status_code=204)
def delete_model_year(
    model_id: int, year: int, force: bool = False, db: Session = Depends(get_db)
):
    used = db.execute(
        text(
            "select count(*) from product_fitment pf join vehicles v on v.id = pf.vehicle_id "
            "where v.model_id = :m and v.year = :y"
        ),
        {"m": model_id, "y": year},
    ).scalar()
    if used and not force:
        conflict(db, f"{used} products fit this year; pass force=true to remove them too")
    db.execute(
        text(
            "delete from product_fitment where vehicle_id in "
            "(select id from vehicles where model_id = :m and year = :y)"
        ),
        {"m": model_id, "y": year},
    )
    db.execute(text("delete from vehicles where model_id = :m and year = :y"), {"m": model_id, "y": year})
    finish(db, refresh=True)


# --------------------------------------------------------------------------
# products
# --------------------------------------------------------------------------
class ProductFields(BaseModel):
    ebay_item_id: Optional[str] = None        # e.g. EBAY-178554199250; optional
    slug: Optional[str] = None
    title: Optional[str] = None
    custom_label_sku: Optional[str] = None    # the eBay custom label, e.g. 9144PSxx120558xx120216; optional
    manufacturer_part_number: Optional[str] = None
    show_part_number: Optional[bool] = None   # customers can only see the manufacturer part number when true
    category_id: Optional[int] = None
    part_manufacturer_id: Optional[int] = None
    part_type: Optional[str] = None
    bore_size_mm: Optional[float] = None
    shim_count: Optional[int] = None
    shim_od_mm: Optional[float] = None
    pressure_rating_bar: Optional[float] = None
    units_per_package: Optional[int] = None
    barcode: Optional[str] = None
    barcode_type: Optional[str] = None
    list_price: Optional[float] = None
    cost: Optional[float] = None
    quantity_on_hand: Optional[int] = None
    reorder_point: Optional[int] = None
    weight_oz: Optional[float] = None
    length_in: Optional[float] = None
    width_in: Optional[float] = None
    height_in: Optional[float] = None
    condition: Optional[str] = None
    description: Optional[str] = None
    is_active: Optional[bool] = None
    is_published: Optional[bool] = None
    is_universal: Optional[bool] = None
    # A universal product shows in the Year/Make/Model search only while this is true.
    # When false it is found under its category (and for any model it has fitment rows for).
    universal_in_vehicle_search: Optional[bool] = None
    # "No vehicle fitment needed" (helmets, apparel, gear): never shown in a vehicle search,
    # and left out of the needs-fitment work list.
    fitment_exempt: Optional[bool] = None


class ProductCreate(ProductFields):
    # Pieces of a kit, picked from a vendor's catalog. When given, the custom label is built from them.
    kit_parts: Optional[list[KitPartIn]] = None
    kit_label_by: str = Field("mfr", pattern="^(mfr|sku)$")  # new label: Autodist parts as manufacturer # or vendor SKU


class ProductUpdate(ProductFields):
    # Our own EI- number. New products always get the next one from the database; an existing product's
    # number can be changed to another EI- number nobody uses yet (see _change_sku).
    sku: Optional[str] = None


# sku (our EI-0000001 number) is never typed in on a NEW product: the database hands out the next number.
PRODUCT_COLUMNS = ", ".join(f"p.{name}" for name in ProductFields.model_fields) + ", p.sku, p.id, p.updated_at"


def _unique_slug(db: Session, base: str, exclude_id: Optional[int] = None) -> str:
    slug, n = base, 1
    while db.execute(
        text("select 1 from products where slug = :s and (cast(:x as bigint) is null or id <> cast(:x as bigint))"),
        {"s": slug, "x": exclude_id},
    ).first():
        n += 1
        slug = f"{base}-{n}"
    return slug


def _clean_sku(raw: Optional[str]) -> str:
    """EI- followed by digits only. Returns it upper-cased, or raises a 400 saying what is wrong."""
    v = (raw or "").strip().upper()
    if not v:
        raise HTTPException(400, "The SKU can't be blank. It has to be EI- followed by a number, like EI-0000123.")
    if not re.fullmatch(re.escape(SKU_PREFIX) + r"\d{1,10}", v):
        raise HTTPException(400, "The SKU has to start with EI- followed by digits only, like EI-0000123.")
    if v == PLACEHOLDER_SKU or int(v[len(SKU_PREFIX):]) == 0:
        raise HTTPException(400, "EI-0000000 is the 'no number yet' placeholder and can't be used as a real SKU.")
    return v


def _change_sku(db: Session, product_id: int, old_sku: Optional[str], new_sku: str) -> dict:
    """
    Gives a product a different EI- number and carries it everywhere it is stored as text, in ONE transaction
    (the caller commits). Everything that points at the product by id (eBay listings, kit/PO lines, stock
    history, fitment, photos) follows on its own. What is copied as text and must be changed here:
      * the shelf barcode label code EIB-xxxxxxx (same digits as the SKU), so a reprinted label scans to the part
      * the SKU written on receiving-issue records for this part
    Refuses (nothing changed) if another product has the SKU or another part already owns the EIB- code.
    """
    used = db.execute(
        text("select id, title from products where upper(sku) = :s and id <> :p limit 1"),
        {"s": new_sku, "p": product_id},
    ).first()
    if used:
        conflict(db, f"{new_sku} is already used by another product ({used.title}). Pick a different number.")
    new_code = shelf_code_for(new_sku)
    owner = db.execute(
        text("select product_id from product_barcodes where upper(code) = upper(:c) and product_id <> :p limit 1"),
        {"c": new_code, "p": product_id},
    ).first()
    if owner:
        conflict(db, f"The shelf barcode {new_code} already belongs to another product. Pick a different number.")
    try:
        db.execute(
            text("update products set sku = :s, updated_at = now() where id = :p"), {"s": new_sku, "p": product_id}
        )
        moved = db.execute(
            text(
                "update product_barcodes set code = :c where id = ("
                "  select id from product_barcodes where product_id = :p and kind = 'shelf' and is_auto "
                "  and code like 'EIB-%' order by id limit 1)"
            ),
            {"c": new_code, "p": product_id},
        ).rowcount
        db.execute(
            text("update po_receiving_issues set sku = :s where product_id = :p"), {"s": new_sku, "p": product_id}
        )
    except IntegrityError:
        conflict(db, f"{new_sku} (or its shelf barcode {new_code}) is already in use. Pick a different number.")
    return {"sku": new_sku, "shelf_code": new_code, "barcode_changed": bool(moved), "old_sku": old_sku}


def _product_or_404(db: Session, product_id: int):
    row = db.execute(
        text(f"select {PRODUCT_COLUMNS} from products p where p.id = :id"), {"id": product_id}
    ).first()
    if not row:
        raise HTTPException(404, "Product not found")
    return row


# A new product starts from these values, so a form that always sends them
# (published = off, active = on, universal = off) is not treated as a change.
_NEW_PRODUCT_DEFAULTS = {
    "is_published": False,
    "is_active": True,
    "is_universal": False,
    "show_part_number": False,
    "universal_in_vehicle_search": True,
    "fitment_exempt": False,
}


def _same(old, new) -> bool:
    """True when saving `new` over `old` would not actually change anything."""
    if old is None or old == "":
        return new is None or new == ""
    if new is None or new == "":
        return False
    if isinstance(old, bool) or isinstance(new, bool):
        return old == new
    if isinstance(old, str) and isinstance(new, str):
        return old.strip() == new.strip()
    try:
        return float(old) == float(new)
    except (TypeError, ValueError):
        return str(old).strip() == str(new).strip()


def _require_field_perms(user: AuthUser, fields: dict, current, covered: tuple[str, ...] = ()) -> None:
    """
    Employees may only change the fields they were granted. Only fields whose
    value really changes count, so the edit form can send the whole product
    back without tripping over fields the employee never touched. `covered`
    lists permissions already implied by the action itself (creating a product
    covers filling in its details).
    """
    need: set[str] = set()
    for key, value in fields.items():
        if _same(current.get(key), value):
            continue
        need.add(FIELD_PERMS.get(key, "products.edit_details"))
    missing = [p for p in sorted(need) if p not in covered and not has_perm(user, p)]
    if missing:
        raise HTTPException(
            403, "You don't have permission to change: " + "; ".join(label_for(p) for p in missing)
        )


@router.get("/categories")
@needs(*READ_LISTS)
def list_categories(db: Session = Depends(get_db)):
    rows = db.execute(
        text("select id, parent_id, name, sort_order from categories order by sort_order, name")
    ).all()
    return [dict(r._mapping) for r in rows]


# Columns the products list can be sorted by (whitelisted: the client never sends SQL).
_PRODUCT_SORTS = {
    "sku": "p.sku",
    "custom_label_sku": "p.custom_label_sku",
    "title": "lower(p.title)",
    "list_price": "p.list_price",
    "quantity_on_hand": total_sql("p"),  # the Qty column: our shelf plus the distributor
    "fitment_count": "(select count(distinct v2.model_id) from product_fitment pf2 join vehicles v2 on v2.id = pf2.vehicle_id where pf2.product_id = p.id)",
    "is_published": "p.is_published",
}


# What each Fitment filter means. The client sends only a key; the SQL is chosen here.
_HAS_FITMENT = "exists (select 1 from product_fitment pf where pf.product_id = p.id)"
FITMENT_FILTERS = {
    # the work list: needs vehicle fitment and has none yet
    "needs_fitment": f"(not coalesce(p.is_universal, false) and not p.fitment_exempt and not {_HAS_FITMENT})",
    "has_fitment": _HAS_FITMENT,
    "universal": "coalesce(p.is_universal, false)",
    "universal_search": "(coalesce(p.is_universal, false) and p.universal_in_vehicle_search)",
    "universal_category": "(coalesce(p.is_universal, false) and not p.universal_in_vehicle_search)",
    "not_vehicle": "p.fitment_exempt",
}

# The one status shown for each product (a product with fitment rows AND a universal setting shows the setting).
_STATUS_SQL = (
    "case when p.fitment_exempt then 'not_vehicle'"
    " when coalesce(p.is_universal, false) and p.universal_in_vehicle_search then 'universal_search'"
    " when coalesce(p.is_universal, false) then 'universal_category'"
    f" when {_HAS_FITMENT} then 'has_fitment'"
    " else 'needs_fitment' end"
)

# The four ways a product can be matched to vehicles: (is_universal, universal_in_vehicle_search, fitment_exempt).
FITMENT_MODES = {
    "vehicle": (False, True, False),
    "universal_search": (True, True, False),
    "universal_category": (True, False, False),
    "not_vehicle": (False, True, True),
}
FitmentMode = Literal["vehicle", "universal_search", "universal_category", "not_vehicle"]

# The Stock filter: where the product can be had from. Shelf = our own stock (for a kit, the kits our single-part products
# can make); a distributor part is what we can order in when the shelf is empty.
_ON_SHELF = f"{shelf_sql('p')} > 0"
# Every piece of the product has enough stock at its distributor to make at least one.
_AT_DISTRIBUTOR = (
    "(exists (select 1 from product_kit_parts ks where ks.product_id = p.id) and not exists ("
    " select 1 from product_kit_parts ks"
    " left join supplier_items si on si.id = ks.supplier_item_id and si.active"
    " where ks.product_id = p.id"
    " and coalesce(si.qty_indiana, 0) + coalesce(si.qty_nevada, 0) + coalesce(si.qty_other, 0) < greatest(coalesce(ks.quantity, 1), 1)))"
)
STOCK_FILTERS = {
    "available": f"({_ON_SHELF} or {_AT_DISTRIBUTOR})",
    "shelf": f"({_ON_SHELF})",
    "no_shelf": f"(not {_ON_SHELF})",
    # has distributor parts, and the distributor cannot supply at least one of them
    "dist_out": f"(exists (select 1 from product_kit_parts kd where kd.product_id = p.id) and not {_AT_DISTRIBUTOR})",
    "distributor_only": f"(not {_ON_SHELF} and exists (select 1 from product_kit_parts ks where ks.product_id = p.id and ks.distributor_id is not null))",
}

# A product's category plus everything under it, so choosing "Apparel" also finds "Apparel > Jackets".
_CATEGORY_TREE = (
    "with recursive tree as ("
    " select id from categories where id = cast(:category_id as bigint)"
    " union all"
    " select c.id from categories c join tree t on c.parent_id = t.id) "
)


def _product_where(
    q: Optional[str] = None,
    category_id: Optional[int] = None,
    published: Optional[bool] = None,
    universal: Optional[bool] = None,
    no_fitment: bool = False,
    fitment: Optional[str] = None,
    source: Optional[str] = None,
    distributor_id: Optional[str] = None,
    brand_id: Optional[int] = None,
    stock: Optional[str] = None,
    exact: bool = False,
) -> tuple[str, dict]:
    """The WHERE clause and parameters shared by the products list, the fitment summary and the bulk change."""
    if fitment and fitment not in FITMENT_FILTERS:
        raise HTTPException(400, "Unknown fitment filter.")
    if source and source != "autodist":
        raise HTTPException(400, "Unknown source.")
    if stock and stock not in STOCK_FILTERS:
        raise HTTPException(400, "Unknown stock filter.")
    dist_none = distributor_id == "none"
    dist_id: Optional[int] = None
    if distributor_id and not dist_none:
        try:
            dist_id = int(distributor_id)
        except ValueError:
            raise HTTPException(400, "Unknown distributor.")
    term = (q or "").strip()
    exact = bool(exact and term)
    params = {
        "like": None if exact else like(q),
        "exact": term.upper() if exact else None,
        "category_id": category_id,
        "published": published,
        "universal": universal,
        "no_fitment": no_fitment,
        "supplier": "autodist",
    }
    where = """
        where (cast(:like as text) is null
               or p.title ilike cast(:like as text)
               or p.ebay_item_id ilike cast(:like as text)
               or p.sku ilike cast(:like as text)
               or p.manufacturer_part_number ilike cast(:like as text)
               or p.custom_label_sku ilike cast(:like as text))
          and (cast(:exact as text) is null
               or upper(btrim(coalesce(p.title, ''))) = cast(:exact as text)
               or upper(btrim(coalesce(p.ebay_item_id, ''))) in (cast(:exact as text), 'EBAY-' || cast(:exact as text))
               or upper(btrim(coalesce(p.sku, ''))) = cast(:exact as text)
               or upper(btrim(coalesce(p.manufacturer_part_number, ''))) = cast(:exact as text)
               or upper(btrim(coalesce(p.custom_label_sku, ''))) = cast(:exact as text))
          and (cast(:category_id as bigint) is null or p.category_id in (select id from tree))
          and (cast(:published as boolean) is null or p.is_published = cast(:published as boolean))
          and (cast(:universal as boolean) is null or p.is_universal = cast(:universal as boolean))
          and (not :no_fitment or %s)
    """ % FITMENT_FILTERS["needs_fitment"]
    if fitment:
        where += f" and {FITMENT_FILTERS[fitment]}"
    if source == "autodist":
        where += " and exists (select 1 from supplier_product_links l where l.product_id = p.id and l.supplier = :supplier)"
    # Distributor: a product belongs to a distributor when one of its parts (product_kit_parts) is supplied by it.
    if dist_id is not None:
        params["dist_id"] = dist_id
        where += " and exists (select 1 from product_kit_parts kp where kp.product_id = p.id and kp.distributor_id = :dist_id)"
    elif dist_none:
        where += " and not exists (select 1 from product_kit_parts kp where kp.product_id = p.id and kp.distributor_id is not null)"
    if brand_id is not None:
        params["brand_id"] = brand_id
        where += " and p.part_manufacturer_id = :brand_id"
    if stock:
        where += f" and {STOCK_FILTERS[stock]}"
    return where, params


@router.get("/products")
@needs(*READ_LISTS)
def list_products(
    q: Optional[str] = None,
    category_id: Optional[int] = None,
    published: Optional[bool] = None,
    universal: Optional[bool] = None,
    no_fitment: bool = False,
    fitment: Optional[str] = None,
    source: Optional[str] = None,
    distributor_id: Optional[str] = None,
    brand_id: Optional[int] = None,
    stock: Optional[str] = None,
    exact: bool = False,
    sort: Optional[str] = None,
    dir: str = "asc",
    limit: int = Query(50, le=200),
    offset: int = 0,
    db: Session = Depends(get_db),
):
    sort_expr = _PRODUCT_SORTS.get(sort or "")
    if sort and not sort_expr:
        raise HTTPException(400, "Unknown sort column.")
    direction = "desc" if dir == "desc" else "asc"
    order_by = f"{sort_expr} {direction} nulls last, p.id desc" if sort_expr else "p.id desc"
    where, params = _product_where(q, category_id, published, universal, no_fitment, fitment, source, distributor_id, brand_id, stock, exact)
    params.update({"limit": limit, "offset": offset})
    total = db.execute(text(f"{_CATEGORY_TREE} select count(*) from products p {where}"), params).scalar()
    rows = db.execute(
        text(
            f"""
            {_CATEGORY_TREE}
            select p.id, p.sku as sku, p.custom_label_sku, p.ebay_item_id, p.title, p.slug, p.list_price, {shelf_sql("p")} as quantity_on_hand, {total_sql("p")} as total_qty,
                   p.category_id, p.is_published, p.is_active, p.is_universal,
                   p.universal_in_vehicle_search, p.fitment_exempt,
                   (select ph.image_key from product_photos ph where ph.product_id = p.id and not coalesce(ph.hidden, false) order by ph.is_primary desc, ph.sort_order, ph.id limit 1) as _photo_key,
                   (select ph.source_url from product_photos ph where ph.product_id = p.id and not coalesce(ph.hidden, false) order by ph.is_primary desc, ph.sort_order, ph.id limit 1) as _photo_src,
                   (select count(distinct v.model_id) from product_fitment pf join vehicles v on v.id = pf.vehicle_id where pf.product_id = p.id) as fitment_count,
                   (select count(*) from product_fitment pfy where pfy.product_id = p.id) as fitment_years,
                   case when nullif(btrim(coalesce(p.custom_label_sku, '')), '') is null
                        then (select count(*) from channel_listings cl where cl.product_id = p.id
                                and regexp_replace(cast(cl.external_id as text), '[^0-9]', '', 'g') <> ''
                                and (exists (select 1 from ebay_report_rows r
                                              where r.item_id = regexp_replace(cast(cl.external_id as text), '[^0-9]', '', 'g')
                                                and nullif(btrim(coalesce(r.custom_label_sku, '')), '') is not null)
                                  or exists (select 1 from ebay_label_import i
                                              where cast(i.item_number as text) = regexp_replace(cast(cl.external_id as text), '[^0-9]', '', 'g')
                                                and nullif(btrim(coalesce(cast(i.custom_label_sku as text), '')), '') is not null)))
                        else 0 end as ebay_listings,
                   {_STATUS_SQL} as fitment_status
            from products p {where}
            order by {order_by} limit :limit offset :offset
            """
        ),
        params,
    ).all()
    items = []
    for r in rows:
        d = dict(r._mapping)
        d["thumb"] = thumb_url(d.pop("_photo_key", None)) or d.pop("_photo_src", None)  # the main photo, for the list's thumbnail
        d.pop("_photo_src", None)
        items.append(d)
    return {"total": total, "items": items}


@router.get("/products/filter-options")
@needs(*READ_LISTS)
def filter_options(distributor_id: Optional[str] = None, db: Session = Depends(get_db)):
    """The choices for the Distributor and Brand filters. Brands are only those of products supplied by the chosen
    distributor ("none" = products with no distributor part); with no distributor chosen, every brand in use."""
    from app.manufacturers import manufacturer_table  # lazy: manufacturers.py imports this module

    dists = db.execute(
        text(
            "select d.id, d.name, count(distinct kp.product_id) as n from po_distributors d "
            "left join product_kit_parts kp on kp.distributor_id = d.id group by d.id, d.name order by lower(d.name)"
        )
    ).all()
    out = {"distributors": [{"id": r.id, "name": r.name, "count": int(r.n or 0)} for r in dists], "brands": []}
    ref = manufacturer_table(db)
    if not ref:
        return out
    cond, params = "", {}
    if distributor_id == "none":
        cond = " and not exists (select 1 from product_kit_parts kp where kp.product_id = p.id and kp.distributor_id is not null)"
    elif distributor_id:
        try:
            params["dist_id"] = int(distributor_id)
        except ValueError:
            raise HTTPException(400, "Unknown distributor.")
        cond = " and exists (select 1 from product_kit_parts kp where kp.product_id = p.id and kp.distributor_id = :dist_id)"
    rows = db.execute(
        text(
            f"select m.id, m.name, count(*) as n from products p join {ref} m on m.id = p.part_manufacturer_id "
            f"where true{cond} group by m.id, m.name order by lower(m.name)"
        ),
        params,
    ).all()
    out["brands"] = [{"id": r.id, "name": r.name, "count": int(r.n)} for r in rows]
    return out


@router.get("/products/fitment-summary")
@needs(*READ_LISTS)
def fitment_summary(
    q: Optional[str] = None,
    category_id: Optional[int] = None,
    published: Optional[bool] = None,
    universal: Optional[bool] = None,
    source: Optional[str] = None,
    distributor_id: Optional[str] = None,
    brand_id: Optional[int] = None,
    stock: Optional[str] = None,
    exact: bool = False,
    db: Session = Depends(get_db),
):
    """How many products are in each fitment status, for the current search and category (the status filter itself is not applied)."""
    where, params = _product_where(q, category_id, published, universal, False, None, source, distributor_id, brand_id, stock, exact)
    row = db.execute(
        text(
            f"""
            {_CATEGORY_TREE}
            select count(*) as total,
                   count(*) filter (where {FITMENT_FILTERS['needs_fitment']}) as needs_fitment,
                   count(*) filter (where {_STATUS_SQL} = 'has_fitment') as has_fitment,
                   count(*) filter (where {_STATUS_SQL} = 'universal_search') as universal_search,
                   count(*) filter (where {_STATUS_SQL} = 'universal_category') as universal_category,
                   count(*) filter (where {_STATUS_SQL} = 'not_vehicle') as not_vehicle
            from products p {where}
            """
        ),
        params,
    ).one()
    return {k: int(v or 0) for k, v in row._mapping.items()}


class FitmentModeIn(BaseModel):
    mode: FitmentMode
    ids: Optional[list[int]] = Field(None, max_length=1000)  # these products ...
    # ... or every product the list is showing (same filters as the list). expected_count is the number
    # the screen showed, so a list that changed in the meantime is refused instead of changing the wrong products.
    q: Optional[str] = None
    category_id: Optional[int] = None
    published: Optional[bool] = None
    universal: Optional[bool] = None
    fitment: Optional[str] = None
    source: Optional[str] = None
    distributor_id: Optional[str] = None
    brand_id: Optional[int] = None
    stock: Optional[str] = None
    exact: bool = False  # the search text must match a whole field, not part of one
    expected_count: Optional[int] = None


class BulkLabelIn(BaseModel):
    ids: list[int] = Field(..., min_length=1, max_length=1000)
    label: str = Field(..., min_length=1, max_length=50)  # 50 = eBay's limit for a custom label
    replace: bool = False  # false = products that already have a label are left alone
    allow_shared: bool = False  # must be true to give ONE label to more than one product


@router.post("/products/bulk-label")
@needs("products.edit_details")
def bulk_label(body: BulkLabelIn, db: Session = Depends(get_db)):
    """Temporary tool on the Products list: give the ticked products one custom label. Products that already have a label
    are skipped unless replace is true. Refused when it would go on more than one product without allow_shared.
    Can be run in batches: products that were labelled in an earlier batch (and are not ticked now) may already use
    the same label; they are merged later. Nothing is sent to eBay."""
    label = body.label.strip()
    if not label or not re.fullmatch(r"[A-Za-z0-9\-_.]+", label):
        raise HTTPException(422, "A custom label can only use letters, numbers, - _ and . (no spaces).")
    ids = list(dict.fromkeys(body.ids))
    rows = db.execute(
        text("select id, custom_label_sku from products where id = any(:ids)"), {"ids": ids}
    ).all()
    todo = [r.id for r in rows if body.replace or not (r.custom_label_sku or "").strip()]
    skipped = len(rows) - len(todo)
    if len(todo) > 1 and not body.allow_shared:
        raise HTTPException(409, f"This would give the same label to {len(todo)} products. Confirm that to continue.")
    if todo:
        try:
            db.execute(
                text("update products set custom_label_sku = :l, updated_at = now() where id = any(:ids)"),
                {"l": label, "ids": todo},
            )
        except IntegrityError:
            conflict(db, f"The label {label} cannot be used on more than one product here (the database requires labels to be unique).")
    db.commit()
    return {"updated": len(todo), "skipped_with_label": skipped, "missing": len(ids) - len(rows), "label": label}


@router.post("/products/fitment-mode")
@needs("fitment.add")
def set_fitment_mode(body: FitmentModeIn, db: Session = Depends(get_db)):
    """Choose how many products match vehicles at once: vehicle-specific, universal (in vehicle search or category only), or not vehicle-based."""
    uni, in_search, exempt = FITMENT_MODES[body.mode]
    sets = (
        "is_universal = :uni, universal_in_vehicle_search = :in_search, fitment_exempt = :exempt, updated_at = now()"
    )
    values = {"uni": uni, "in_search": in_search, "exempt": exempt}
    if body.ids is not None:
        ids = sorted(set(body.ids))
        if not ids:
            raise HTTPException(400, "No products selected.")
        n = db.execute(text(f"update products set {sets} where id = any(:ids)"), {**values, "ids": ids}).rowcount
    else:
        has_filter = any(
            v not in (None, "") for v in (body.q, body.category_id, body.published, body.universal, body.fitment, body.source,
                      body.distributor_id, body.brand_id, body.stock)
        )
        if not has_filter:
            raise HTTPException(400, "Pick a category, search or filter first. This will not change the whole catalog at once.")
        where, params = _product_where(
            body.q, body.category_id, body.published, body.universal, False, body.fitment, body.source,
            body.distributor_id, body.brand_id, body.stock, body.exact,
        )
        matched = db.execute(text(f"{_CATEGORY_TREE} select count(*) from products p {where}"), params).scalar() or 0
        if body.expected_count is None or matched != body.expected_count:
            conflict(db, f"The list now has {matched} products, not {body.expected_count}. Nothing was changed. Reload the list and try again.")
        n = db.execute(
            text(f"{_CATEGORY_TREE} update products set {sets} where id in (select p.id from products p {where})"),
            {**params, **values},
        ).rowcount
    finish(db, refresh=True)
    return {"updated": n, "mode": body.mode}


# --------------------------------------------------------------------------
# delete products (admin only; always previewed first)
# --------------------------------------------------------------------------
# A product is NOT deleted while anything below still points at it: this is history (orders, sales, stock movements, purchase
# orders) or something live (a marketplace listing, stock on hand). Those products are listed in the preview with the reason
# and skipped. Unpublish or deactivate them instead. Each query returns (product_id, n).
_DELETE_BLOCKERS: list[tuple[str, str]] = [
    ("customer orders", "select product_id, count(*) as n from order_items where product_id = any(:ids) group by product_id"),
    ("sales", "select product_id, count(*) as n from sales_transactions where product_id = any(:ids) group by product_id"),
    ("stock movements", "select product_id, count(*) as n from inventory_transactions where product_id = any(:ids) group by product_id"),
    ("purchase order lines", "select product_id, count(*) as n from purchase_order_lines where product_id = any(:ids) group by product_id"),
    ("purchase order lines", "select product_id, count(*) as n from po_lines where product_id = any(:ids) group by product_id"),
    ("marketplace listings", "select product_id, count(*) as n from channel_listings where product_id = any(:ids) group by product_id"),
    ("linked eBay listings", "select product_id, count(*) as n from ebay_listings where product_id = any(:ids) group by product_id"),
    ("eBay order lines", "select product_id, count(*) as n from ebay_order_lines where product_id = any(:ids) group by product_id"),
    ("stock reservations", "select product_id, count(*) as n from stock_reservations where product_id = any(:ids) group by product_id"),
    ("warehouse stock on hand", "select product_id, sum(quantity) as n from warehouse_stock where product_id = any(:ids) and quantity > 0 group by product_id"),
]
# Descriptive rows that go with the product. Deleted explicitly (a table this database does not have is skipped).
_DELETE_WITH_PRODUCT = [
    "product_fitment", "product_photos", "product_item_specifics", "product_kit_parts", "product_barcodes",
    "supplier_product_links", "fitment_proposals", "inventory_label_checks", "warehouse_stock",
]


def _missing_table(e: DBAPIError) -> bool:
    return getattr(getattr(e, "orig", None), "pgcode", None) == "42P01"  # undefined_table


def _delete_check(db: Session, ids: list[int]) -> dict:
    """What a delete of these products would do. Changes nothing."""
    ids = sorted(set(ids))
    prods = db.execute(
        text(
            "select p.id, p.sku_display, p.title, p.custom_label_sku, p.is_published, coalesce(p.quantity_on_hand, 0) as qoh, "
            "  (select count(*) from product_photos x where x.product_id = p.id) as photos, "
            "  (select count(*) from product_fitment x where x.product_id = p.id) as fitment, "
            "  (select count(*) from product_kit_parts x where x.product_id = p.id) as kit_parts, "
            "  (select count(*) from supplier_product_links x where x.product_id = p.id) as supplier_links "
            "from products p where p.id = any(:ids) order by p.id"
        ),
        {"ids": ids},
    ).all()
    reasons: dict[int, dict[str, int]] = {p.id: {} for p in prods}
    for p in prods:
        if p.qoh and p.qoh > 0:
            reasons[p.id]["stock on hand"] = int(p.qoh)
    for label, sql in _DELETE_BLOCKERS:
        try:
            with db.begin_nested():
                rows = db.execute(text(sql), {"ids": ids}).all()
        except DBAPIError as e:
            if _missing_table(e):
                continue  # this database has no such table, so nothing can point from it
            raise HTTPException(500, f"Could not check {label} before deleting, so nothing was deleted.")
        for r in rows:
            if r.product_id in reasons and r.n:
                reasons[r.product_id][label] = reasons[r.product_id].get(label, 0) + int(r.n)
    deletable, blocked = [], []
    for p in prods:
        row = {"id": p.id, "sku": p.sku_display, "title": p.title, "label": p.custom_label_sku, "published": bool(p.is_published)}
        if reasons[p.id]:
            blocked.append({**row, "reasons": reasons[p.id]})
        else:
            deletable.append({**row, "photos": int(p.photos), "fitment": int(p.fitment), "kit_parts": int(p.kit_parts),
                              "supplier_links": int(p.supplier_links)})
    found = {p.id for p in prods}
    return {"requested": len(ids), "missing": [i for i in ids if i not in found], "deletable": deletable, "blocked": blocked}


class BulkDeleteIn(BaseModel):
    ids: list[int] = Field(..., min_length=1, max_length=200)  # ticked products only; there is no "delete the whole list"
    confirm: Optional[int] = None  # delete only: the number of products the preview said would be deleted


@router.post("/products/bulk-delete/preview")
def bulk_delete_preview(body: BulkDeleteIn, db: Session = Depends(get_db), user: AuthUser = Depends(require_admin)):
    """Step 1: say what would be deleted and what cannot be. Changes nothing."""
    return _delete_check(db, body.ids)


@router.post("/products/bulk-delete")
def bulk_delete(body: BulkDeleteIn, db: Session = Depends(get_db), user: AuthUser = Depends(require_admin)):
    """Step 2: delete the products the preview listed as deletable. The caller must send back the count it was shown (confirm),
    so a selection that changed in the meantime is refused. Products with history or live listings are skipped, never deleted.
    All or nothing: one database error undoes the whole delete."""
    check = _delete_check(db, body.ids)
    todo = [d["id"] for d in check["deletable"]]
    if not todo:
        raise HTTPException(409, "None of the ticked products can be deleted. Nothing was changed.")
    if body.confirm != len(todo):
        conflict(db, f"{len(todo)} products can be deleted now, not {body.confirm}. Nothing was changed. Preview again.")
    try:
        for table in _DELETE_WITH_PRODUCT:
            try:
                with db.begin_nested():
                    db.execute(text(f"delete from {table} where product_id = any(:ids)"), {"ids": todo})
            except DBAPIError as e:
                if getattr(getattr(e, "orig", None), "pgcode", None) not in ("42P01", "42703"):  # no such table / column here
                    raise
        gone = db.execute(text("delete from products where id = any(:ids) returning id"), {"ids": todo}).all()
        finish(db, refresh=True)
    except (IntegrityError, DBAPIError) as e:
        db.rollback()
        detail = str(getattr(e, "orig", e)).strip().splitlines()[0][:200] if str(getattr(e, "orig", e)).strip() else "database error"
        raise HTTPException(409, f"The database still has records that point at one of these products, so nothing was deleted. ({detail})")
    log.warning(
        "products deleted by %s: %s", user.email,
        [(d["id"], d["sku"], d["label"], d["title"]) for d in check["deletable"]],
    )
    return {"deleted": len(gone), "skipped": len(check["blocked"]), "blocked": check["blocked"]}


@router.get("/products/{product_id}")
@needs(*READ_LISTS)
def get_product(product_id: int, db: Session = Depends(get_db), user: AuthUser = Depends(current_user)):
    row = _product_or_404(db, product_id)
    photos = db.execute(
        text(
            "select id, source_url, storage_path, image_key, is_primary, hidden, sort_order from product_photos "
            "where product_id = :id order by is_primary desc, sort_order, id"
        ),
        {"id": product_id},
    ).all()
    out = []
    for p in photos:
        d = dict(p._mapping)
        d["thumb"] = thumb_url(d["image_key"]) or d["source_url"]
        out.append(d)
    data = {**dict(row._mapping), "photos": out}
    try:  # the website's own Drop ship tick (set through /products/{id}/web-dropship); eBay drop shipping is set per listing
        data["web_dropship_ok"] = bool(db.execute(text("select coalesce(web_dropship_ok, false) from products where id = :i"), {"i": product_id}).scalar())
    except Exception:
        db.rollback()
        data["web_dropship_ok"] = False
    if not has_perm(user, "products.edit_price"):
        data.pop("cost", None)  # what the shop paid is only shown to people who can change prices
    return data


class WebDropshipIn(BaseModel):
    on: bool


@router.post("/products/{product_id}/web-dropship")
@needs("products.publish")
def set_web_dropship(product_id: int, body: WebDropshipIn, db: Session = Depends(get_db)):
    """Tick or untick Drop ship for WEBSITE orders of this product. It does not touch eBay (those ticks are per listing in Sales
    channels). Ticked: the website shows the distributor's stock and a paid order is ordered from the distributor automatically.
    Needs every part of the product matched to the distributor's catalog."""
    from app.availability import NO_DISTRIBUTOR_MSG, has_distributor

    _product_or_404(db, product_id)
    if body.on and not has_distributor(db, product_id):
        raise HTTPException(409, NO_DISTRIBUTOR_MSG)
    db.execute(
        text("update products set web_dropship_ok = :v, updated_at = now() where id = :i"), {"v": body.on, "i": product_id}
    )
    db.commit()
    return {"web_dropship_ok": body.on}


@router.post("/products", status_code=201)
@needs("products.create")
def create_product(body: ProductCreate, db: Session = Depends(get_db), user: AuthUser = Depends(current_user)):
    fields = body.model_dump(exclude_unset=True)
    kit_parts = body.kit_parts or []
    fields.pop("kit_parts", None)
    label_by = fields.pop("kit_label_by", "mfr")
    if not fields.get("title"):
        raise HTTPException(400, "A title is required")
    if "ebay_item_id" in fields:
        fields["ebay_item_id"] = clean_ebay_item_id(fields["ebay_item_id"])
    _require_field_perms(user, fields, _NEW_PRODUCT_DEFAULTS, covered=("products.edit_details",))
    if "description" in fields:
        fields["description"] = clean_description(fields["description"])
    if "part_type" in fields:
        fields["part_type"] = canonical_part_type(db, fields["part_type"])  # only a type on the list (blank allowed)
    fields["slug"] = _unique_slug(db, slugify(fields.get("slug") or fields["title"]))
    cols = ", ".join(fields)  # keys come from the model, not the client
    vals = ", ".join(f":{k}" for k in fields)
    try:
        new_id = db.execute(
            text(f"insert into products ({cols}) values ({vals}) returning id"), fields
        ).scalar()
    except IntegrityError:
        conflict(db, "A product with that eBay item ID already exists")
    cls = None
    if kit_parts:
        if not has_perm(user, "products.edit_details") and not has_perm(user, "products.create"):
            conflict(db, "You don't have permission to set kit parts.")
        cls = replace_parts(db, new_id, kit_parts, label_by)["cls"]  # builds and stores the custom label
    photos = catalog_photos_for_product(db, new_id) if kit_parts else {}  # one catalog part: its photos become the product's
    finish(db, refresh=True)
    if photos:
        start_photo_downloads(photos)
    return {"id": new_id, "slug": fields["slug"], "custom_label_sku": cls}


@router.patch("/products/{product_id}")
@needs("products.edit_details", "products.edit_price", "products.publish", "inventory.adjust", "fitment.add")
def update_product(
    product_id: int,
    body: ProductUpdate,
    db: Session = Depends(get_db),
    user: AuthUser = Depends(current_user),
):
    current = _product_or_404(db, product_id)
    fields = body.model_dump(exclude_unset=True)
    if not fields:
        raise HTTPException(400, "Nothing to update")
    _require_field_perms(user, fields, current._mapping)
    # Clean only a description that really changed. This runs after the
    # permission check, so an employee who may not edit details can still save
    # the form with the description untouched.
    if "description" in fields and not _same(current._mapping.get("description"), fields["description"]):
        fields["description"] = clean_description(fields["description"])
    if "title" in fields and not fields["title"]:
        raise HTTPException(400, "title cannot be empty")
    if "ebay_item_id" in fields:
        fields["ebay_item_id"] = clean_ebay_item_id(fields["ebay_item_id"])
    # A changed Part type must be on the Part type list (an unchanged old value is left alone).
    if "part_type" in fields and not _same(current._mapping.get("part_type"), fields["part_type"]):
        fields["part_type"] = canonical_part_type(db, fields["part_type"])
    # A product made of parts takes its Manufacturer part # from the part lines (edit it there); a stale value from the form is ignored.
    if "manufacturer_part_number" in fields and mpn_locked(db, product_id):
        fields["manufacturer_part_number"] = parts_mpn(db, product_id)
    if "slug" in fields:
        fields["slug"] = _unique_slug(db, slugify(fields["slug"] or ""), exclude_id=product_id)
    new_sku = None
    if "sku" in fields:
        wanted = _clean_sku(fields.pop("sku"))
        if wanted != (current._mapping.get("sku") or "").strip().upper():
            new_sku = wanted
    if fields:
        sets = ", ".join(f"{k} = :{k}" for k in fields)
        try:
            db.execute(
                text(f"update products set {sets}, updated_at = now() where id = :id"),
                {**fields, "id": product_id},
            )
        except IntegrityError:
            conflict(db, "That eBay item ID or slug is already used by another product")
    sku_result = _change_sku(db, product_id, current._mapping.get("sku"), new_sku) if new_sku else None
    finish(db, refresh=True)
    # A changed custom label must reach every linked eBay listing: the screen calls POST /kits/{id}/sync next.
    out = {"id": product_id, "updated": list(fields) + (["sku"] if sku_result else []), "cls_changed": "custom_label_sku" in fields}
    if sku_result:
        out.update(sku_result)
    return out


# --------------------------------------------------------------------------
# product <-> fitment
# --------------------------------------------------------------------------
class FitmentAdd(BaseModel):
    model_id: int
    all_years: bool = False          # every year the model has
    year_from: Optional[int] = None  # a range ...
    year_to: Optional[int] = None
    years: Optional[list[int]] = None  # ... and/or individually ticked years
    notes: Optional[str] = None


class FitmentRemove(BaseModel):
    vehicle_ids: Optional[list[int]] = None
    model_id: Optional[int] = None   # remove this product from the whole model


@router.get("/products/{product_id}/fitment")
@needs(*READ_LISTS)
def product_fitment(product_id: int, db: Session = Depends(get_db)):
    prod = _product_or_404(db, product_id)
    rows = db.execute(
        text(
            """
            select vm.id as model_id, mk.name as make, vm.name as model,
                   vt.slug as vehicle_type, v.id as vehicle_id, v.year, v.submodel, pf.notes
            from product_fitment pf
            join vehicles v on v.id = pf.vehicle_id
            join vehicle_models vm on vm.id = v.model_id
            join vehicle_makes mk on mk.id = vm.make_id
            left join vehicle_types vt on vt.id = vm.vehicle_type_id
            where pf.product_id = :id
            order by mk.name, vm.name, v.year
            """
        ),
        {"id": product_id},
    ).all()
    models: dict[int, dict] = {}
    for r in rows:
        m = models.setdefault(
            r.model_id,
            {
                "model_id": r.model_id,
                "make": r.make,
                "model": r.model,
                "vehicle_type": r.vehicle_type,
                "years": [],
            },
        )
        m["years"].append({"vehicle_id": r.vehicle_id, "year": r.year, "submodel": r.submodel})
    return {"is_universal": prod.is_universal, "models": list(models.values()), "catalog_fitment": _catalog_fitment_info(db, product_id)}


def _catalog_fitment_part(db: Session, product_id: int):
    """The Rocky Mountain catalog part whose fitment cell can be copied onto this product, or None.
    Only for a product with exactly ONE distributor part, and that part is a Rocky Mountain catalog part with a fitment cell
    (a kit's parts each fit different machines; the "Compare kit parts' fitment" button handles those)."""
    try:
        with db.begin_nested():
            return db.execute(
                text(
                    "select s.id, s.sku, s.fitment from product_kit_parts k join supplier_items s on s.id = k.supplier_item_id "
                    "where k.product_id = :p and s.supplier = 'rmatv' and nullif(btrim(coalesce(s.fitment, '')), '') is not null "
                    "and (select count(*) from product_kit_parts z where z.product_id = :p) = 1 limit 1"
                ),
                {"p": product_id},
            ).first()
    except Exception:
        return None  # the fitment column is not there yet (Rocky Mountain never set up)


def _catalog_fitment_info(db: Session, product_id: int) -> Optional[dict]:
    """What the fitment panel needs to offer "Get fitment from Rocky Mountain": the part's SKU and how many machines its cell names."""
    part = _catalog_fitment_part(db, product_id)
    if not part:
        return None
    from app.rmatv import _parse_fitment_cell  # late import: rmatv imports this module

    parsed, _bad = _parse_fitment_cell(part.fitment)
    return {"sku": part.sku, "machines": len(parsed)} if parsed else None


@router.post("/products/{product_id}/fitment/from-catalog")
@needs("fitment.add")
def fitment_from_catalog(product_id: int, db: Session = Depends(get_db)):
    """The "Get fitment" button on the Fitment bar, for products made from a Rocky Mountain part before making a product copied the
    part's fitment. Does exactly what making the product does now (rmatv._apply_fitment): one product_fitment row per machine and
    year in the part's fitment cell, adding a make, model or year to the fitment tool only when it is new. Rows already there are kept."""
    _product_or_404(db, product_id)
    part = _catalog_fitment_part(db, product_id)
    if not part:
        raise HTTPException(404, "This product's distributor part is not a Rocky Mountain catalog part with fitment.")
    from app.rmatv import _apply_fitment

    try:
        c = _apply_fitment(db, product_id, part.fitment)
    except Exception as e:
        db.rollback()
        raise HTTPException(500, f"Could not add the fitment: {str(e)[:300]}")
    if not c["entries"]:
        db.rollback()
        raise HTTPException(422, f"The fitment of {part.sku} in the Rocky Mountain catalog could not be read.")
    db.commit()
    return {"sku": part.sku, **c}


@router.post("/products/{product_id}/label-from-ebay")
@needs("products.edit_details")
def label_from_ebay(product_id: int, db: Session = Depends(get_db)):
    """The "Get label from eBay" button on the Products list. Only for a product with NO custom label that has eBay
    listings linked to it. Walks the linked listings in order and takes the custom label of the first one that has one,
    looking in the Active listings report (ebay_report_rows), then the Inventory labels (ebay_label_import). The label goes on the product, and onto the saved copy of every linked listing
    that has none, so the eBay sales channel Listings page shows it. Nothing is sent to eBay (those listings already
    carry the label, or can be sent with "Update eBay label" there). Refused when another product already has that label."""
    prod = db.execute(text("select id, custom_label_sku from products where id = :i"), {"i": product_id}).first()
    if not prod:
        raise HTTPException(404, "Product not found")
    if (prod.custom_label_sku or "").strip():
        raise HTTPException(409, f"This product already has the custom label {prod.custom_label_sku.strip()}.")
    items = [
        r[0]
        for r in db.execute(
            text(
                "select regexp_replace(cast(cl.external_id as text), '[^0-9]', '', 'g') from channel_listings cl "
                "where cl.product_id = :p and regexp_replace(cast(cl.external_id as text), '[^0-9]', '', 'g') <> '' order by cl.id"
            ),
            {"p": product_id},
        ).all()
    ]
    if not items:
        raise HTTPException(404, "This product has no eBay listing linked to it.")
    label, source, found_item = "", "", ""
    for item in items:
        for src, sql in (
            ("Active listings", "select custom_label_sku from ebay_report_rows where item_id = :i"),
            ("Inventory", "select custom_label_sku from ebay_label_import where cast(item_number as text) = :i"),
        ):
            try:
                with db.begin_nested():
                    rows = db.execute(text(sql), {"i": item}).all()
            except Exception:
                continue  # a table that is not there yet
            for (v,) in rows:
                v = str(v or "").strip()
                if v:
                    label, source, found_item = v, src, item
                    break
            if label:
                break
        if label:
            break
    if not label:
        raise HTTPException(404, f"None of this product's {len(items)} eBay listing(s) has a custom label in the Active listings or Inventory data. Upload a fresh Active listings report first.")
    other = db.execute(
        text("select id, sku_display from products where lower(btrim(custom_label_sku)) = lower(:l) and id <> :p limit 1"),
        {"l": label, "p": product_id},
    ).first()
    if other:
        raise HTTPException(409, f"Listing {found_item} has the label {label}, but product {other.sku_display or other.id} already uses it. Merge or relink them first.")
    try:
        db.execute(text("update products set custom_label_sku = :l, updated_at = now() where id = :p"), {"l": label, "p": product_id})
    except IntegrityError:
        conflict(db, f"The label {label} is already used by another product.")
    filled = 0
    for item in items:
        for tbl in ("ebay_report_rows", "ebay_api_details"):
            try:
                with db.begin_nested():
                    filled += db.execute(
                        text(f"update {tbl} set custom_label_sku = :l where item_id = :i and nullif(btrim(coalesce(custom_label_sku, '')), '') is null"),
                        {"l": label, "i": item},
                    ).rowcount or 0
            except Exception:
                pass
    db.commit()
    return {"id": product_id, "custom_label_sku": label, "source": source, "from_item": found_item, "listing_copies_filled": filled, "listings": len(items)}


@router.post("/products/{product_id}/fitment", status_code=201)
@needs("fitment.add")
def add_product_fitment(product_id: int, body: FitmentAdd, db: Session = Depends(get_db)):
    _product_or_404(db, product_id)
    available = db.execute(
        text("select id, year from vehicles where model_id = :m"), {"m": body.model_id}
    ).all()
    if not available:
        raise HTTPException(404, "That model has no years yet; add years to the model first")
    available_years = {v.year for v in available}

    if body.all_years:
        wanted = set(available_years)
    else:
        wanted = set(body.years or [])
        if body.year_from is not None and body.year_to is not None:
            if body.year_from > body.year_to:
                raise HTTPException(400, "year_from must be <= year_to")
            wanted |= set(range(body.year_from, body.year_to + 1))
    if not wanted:
        raise HTTPException(400, "Choose all years, a year range, or at least one year")

    vehicle_ids = [v.id for v in available if v.year in wanted]
    skipped = sorted(wanted - available_years)
    added = 0
    if vehicle_ids:
        added = db.execute(
            text(
                "insert into product_fitment (product_id, vehicle_id, notes, source) "
                "select :pid, v.id, :notes, 'admin' from vehicles v "
                "where v.id = any(cast(:vids as bigint[])) "
                "and not exists (select 1 from product_fitment pf "
                "                where pf.product_id = :pid and pf.vehicle_id = v.id)"
            ),
            {"pid": product_id, "vids": vehicle_ids, "notes": body.notes},
        ).rowcount
    finish(db, refresh=True)
    return {"added": added, "already_present": len(vehicle_ids) - added, "skipped_years": skipped}


@router.post("/products/{product_id}/fitment/remove")
@needs("fitment.remove")
def remove_product_fitment(product_id: int, body: FitmentRemove, db: Session = Depends(get_db)):
    _product_or_404(db, product_id)
    if body.vehicle_ids:
        res = db.execute(
            text(
                "delete from product_fitment where product_id = :pid "
                "and vehicle_id = any(cast(:vids as bigint[]))"
            ),
            {"pid": product_id, "vids": body.vehicle_ids},
        )
    elif body.model_id:
        res = db.execute(
            text(
                "delete from product_fitment where product_id = :pid and vehicle_id in "
                "(select id from vehicles where model_id = :m)"
            ),
            {"pid": product_id, "m": body.model_id},
        )
    else:
        raise HTTPException(400, "Provide vehicle_ids or model_id")
    finish(db, refresh=True)
    return {"removed": res.rowcount}
