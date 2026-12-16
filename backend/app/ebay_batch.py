"""
Batch eBay drafts: one DRAFT per machine (make + model) for each of many products, held for review before anything is listed.
A machine eBay's vehicle list has no name for (a trim such as "GSX 600 Limited", a track length such as "Summit 800 X 151") is placed under
the eBay model its name starts with, or whose words are all in its name in any order ("850 RMK KHAOS Matryx" = eBay's "RMK KHAOS MATRYX 850").
Each trim is a draft of its own, with the trim in the title and compat rows for the eBay model. Track lengths and lug heights never split a
draft: all the track lengths of one model share one draft, named in the description's Fits line, and each is sent to eBay as a Submodel
("146in", "163 3in") when eBay lists it. That holds for machines eBay cannot place at all too: one draft per model, and the notes name the
closest eBay models, so a naming mismatch can be told from data eBay does not have.

Mounted at /admin/ebay-batch/* (owner/admin only). It only BUILDS drafts, in the same table and shape as ebay_newdraft.py
(ebay_listing_copies, status 'draft'), so the existing editor (/admin/ebay-copy?id=), the VerifyAddFixedPriceItem preview and the
list step in ebay_copy.py are the only way a draft goes live. Nothing is sent to eBay here except reads (GetItem on the mold).

  GET  /products?q=            products matching every word, with how many machines each fits
  GET  /molds?q=               existing listings (active, ended, ...) and drafts that can be the mold
  POST /plan                   {product_ids}  each product's machines and years, which look already listed or drafted
  POST /titles                 {product_id, mode, base, show_mpn, model_ids?}  sample titles, nothing saved
  POST /ship-quote             {product_id, zone?, margin?}  Priority and Express prices worked out from the product's weight and box size
  GET  /ship-rates, POST /ship-rates/import   the loaded USPS price list, and loading a new one (app/ship_rates.py)
  POST /create                 {product_id, store, mold, mode, base, show_mpn, model_ids, selected?, ship_prices?, batch_id?}  save up to 25 drafts (machines folded into one draft count once)
  GET  /batches                recent batches
  GET  /batch/{batch_id}       the drafts of a batch, for the review screen
  POST /batch/{batch_id}/reviewed  {copy_ids, reviewed}
  POST /batch/{batch_id}/delete    {copy_ids}  delete drafts of the batch that are still drafts
  POST /batch/{batch_id}/delete-all  delete every draft of the batch that is still a draft (listed ones are kept)

The mold is an existing listing (or a draft) of ANY product. It supplies what is the same for every listing: category, shipping and
return rules or business policies, location, handling time, store categories, best-offer setting. The product supplies the rest
(description, photos, item specifics, price, custom label). Per machine only these change: the title, the Fits line of the
description, and the compatibility table (only this machine's rows, all its years).

The manufacturer part number is left out of the draft (not as MPN, not as an item specific, not in a title made from the product
title) unless show_mpn is true.
"""
import copy
import json
import logging
import re
import time
import uuid
from typing import NamedTuple, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.auth import AuthUser, require_admin
from app.database import get_db
from app.ebay_batch_text import add_fit_line, build_title, swap_fit_line, years_line
from app.ebay_match import nk as _mnk, parse_track, place_model
from app.ebay_copy import NO_TABLE, _extras, _has_profiles, _has_terms, _terms_problem
from app.ebay_edit import ITEM_RE, _money, _read_item
from app.ebay_newdraft import (_COPIED, _DIG, MAX_COMPAT_ROWS, _brand_for, _fitment_rows, _photos_of, _remember_brand,
                               _specifics_of, condition_id)
from app.ebay_oauth import _store_row

log = logging.getLogger(__name__)

router = APIRouter(prefix="/ebay-batch", tags=["admin-ebay-batch"], dependencies=[Depends(require_admin)])

MAX_PER_CALL = 25      # drafts made by one /create call (each reads eBay's vehicle lists)
MOLD_TTL = 600         # seconds a mold read from eBay is reused
_mold_cache: dict = {}


def _norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", str(s or "").lower())


def _words(q: str) -> list[str]:
    return [w for w in re.split(r"\s+", (q or "").strip()) if w][:8]


# --------------------------------------------------------------------------
# finding products and a mold
# --------------------------------------------------------------------------
@router.get("/products")
def find_products(q: str = "", db: Session = Depends(get_db)):
    ws = _words(q)
    if not ws:
        return {"products": []}
    params = {f"w{i}": f"%{w}%" for i, w in enumerate(ws)}
    cond = " and ".join(f"(p.title ilike :w{i} or p.sku_display ilike :w{i} or p.custom_label_sku ilike :w{i})" for i in range(len(ws)))
    rows = db.execute(
        text(
            f"""
            select p.id, p.title, p.sku_display, p.custom_label_sku, p.list_price, p.is_universal, p.fitment_exempt,
              (select count(distinct coalesce(vmo.parent_model_id, vmo.id))
                 from product_fitment pf join vehicles v on v.id = pf.vehicle_id join vehicle_models vmo on vmo.id = v.model_id
                where pf.product_id = p.id) as machines,
              (select count(*) from channel_listings cl where cl.product_id = p.id and {_DIG} <> '') as listings
            from products p where {cond}
            order by p.title limit 300
            """
        ), params,
    ).all()
    return {"products": [
        {"id": r.id, "title": r.title, "sku": r.sku_display, "custom_label": r.custom_label_sku,
         "price": float(r.list_price) if r.list_price is not None else None, "machines": int(r.machines or 0),
         "listings": int(r.listings or 0), "universal": bool(r.is_universal or r.fitment_exempt)}
        for r in rows]}


@router.get("/molds")
def find_molds(q: str = "", db: Session = Depends(get_db)):
    ws = _words(q)
    if not ws:
        return {"listings": [], "drafts": []}
    params = {f"w{i}": f"%{w}%" for i, w in enumerate(ws)}
    # each word may be in the title or be (part of) the item number, so pasting an item number finds the listing
    cond = " and ".join(f"(coalesce(r.title, a.title, p.title) ilike :w{i} or {_DIG} ilike :w{i})" for i in range(len(ws)))
    rows = db.execute(
        text(
            f"""
            select * from (
              select distinct on ({_DIG}) cl.store, cl.status, {_DIG} as item_id,
                     coalesce(r.title, a.title, p.title) as title, cl.id as clid
              from channel_listings cl join products p on p.id = cl.product_id
              left join ebay_report_rows r on r.item_id = {_DIG}
              left join ebay_api_details a on a.item_id = {_DIG}
              where {_DIG} <> '' and {cond}
              order by {_DIG}, cl.id desc
            ) x order by (lower(coalesce(status, '')) = 'active') desc, clid desc limit 40
            """
        ), params,
    ).all()
    drafts = []
    try:
        dc = " and ".join(f"((data->>'title') ilike :w{i} or coalesce(new_item_id, '') ilike :w{i} or coalesce(source_item_id, '') ilike :w{i})" for i in range(len(ws)))
        drafts = [{"copy_id": r.id, "store": r.store, "title": r.title or ""} for r in db.execute(
            text(f"select id, store, data->>'title' as title from ebay_listing_copies where status = 'draft' and coalesce(store, '') <> '' and {dc} "
                 "order by updated_at desc limit 15"), params).all()]
    except Exception:
        db.rollback()
    return {"listings": [{"store": r.store, "status": r.status, "item_id": r.item_id, "title": r.title} for r in rows], "drafts": drafts}


# --------------------------------------------------------------------------
# machines of a product
# --------------------------------------------------------------------------
def _machines(rows) -> tuple[list[dict], int]:
    """[{model_id, make, model, years, rows}] one per make + model (a submodel counts under its parent), and how many rows had no year."""
    groups: dict[int, dict] = {}
    no_year = 0
    for r in rows:
        if r.year is None:
            no_year += 1
            continue
        g = groups.setdefault(int(r.model_id), {"model_id": int(r.model_id), "make": r.make, "model": r.model, "years": set(), "rows": []})
        g["years"].add(int(r.year))
        g["rows"].append(r)
    out = [{**g, "years": sorted(g["years"])} for g in groups.values()]
    out.sort(key=lambda g: (str(g["make"]).lower(), str(g["model"]).lower()))
    return out, no_year


def _listing_titles(db: Session, product_id: int) -> list[str]:
    rows = db.execute(
        text(f"select coalesce(r.title, a.title) as t from channel_listings cl left join ebay_report_rows r on r.item_id = {_DIG} "
             f"left join ebay_api_details a on a.item_id = {_DIG} where cl.product_id = :p and {_DIG} <> ''"), {"p": product_id}).all()
    return [r.t for r in rows if r.t]


def _drafted_models(db: Session, product_id: int) -> dict[int, int]:
    """{model_id: draft id}, including machines that were folded into another machine's draft (machine_model_ids)."""
    try:
        rows = db.execute(
            text("select cast(data->>'machine_model_id' as bigint) as m, id from ebay_listing_copies "
                 "where product_id = :p and status = 'draft' and data->>'machine_model_id' is not null "
                 "union all "
                 "select cast(x as bigint) as m, c.id from ebay_listing_copies c, "
                 "jsonb_array_elements_text(case when jsonb_typeof(c.data->'machine_model_ids') = 'array' then c.data->'machine_model_ids' else cast('[]' as jsonb) end) x "
                 "where c.product_id = :p and c.status = 'draft'"), {"p": product_id}).all()
    except Exception:
        db.rollback()
        return {}
    return {int(r.m): int(r.id) for r in rows}


class Key(NamedTuple):
    """Where eBay's lists place one of our machines. Indexes 0-3 are (eBay make, eBay model, exact, trim)."""
    make: str
    model: str
    exact: bool            # our name is one eBay lists
    trim: str              # what is left of our name after eBay's model, without track length or lug height
    subs: list             # Submodel spellings to try for its track length
    track: Optional[str]


def _ebay_group_keys(db: Session, category_id: str, machines: list[dict]) -> dict[int, Key]:
    """{model_id: Key} for the machines eBay's lists can place. exact is False for a machine whose name eBay does not list but that starts
    with one eBay does (GSX 600 Limited -> GSX 600, Summit 800 X 144 -> Summit 800), or whose words are all in eBay's model in another
    order (850 RMK KHAOS Matryx 155 -> RMK KHAOS MATRYX 850). trim is what is left of its name after eBay's model, without a track length or
    lug height ("Limited", "X"): each trim is a listing of its own, and the track lengths of one trim share it. A machine eBay cannot
    place at all is left out of the answer."""
    from app import ebay_vocab as ev
    from app.ebay_newdraft import _ebay_names
    out: dict[int, Key] = {}
    try:
        have = ev.properties(category_id)
        make_name = next((p for p in have if p.lower() == "make"), "Make")
        model_name = next((p for p in have if p.lower() == "model"), "Model")
        makes = ev.values(category_id, make_name, {})
    except Exception:
        return out
    models_by_make: dict[str, list[str]] = {}
    for m in machines:
        try:
            cands = _ebay_names(db, m["model_id"], m["make"], m["model"])
            emake = ev._pick(makes, [mk for mk, _ in cands])
            if not emake:
                continue
            if emake not in models_by_make:
                models_by_make[emake] = ev.values(category_id, model_name, {make_name: emake})
            models = models_by_make[emake]
            exact = ev._pick(models, [mo for mk, mo in cands if ev.nk(mk) == ev.nk(emake)] + [m["model"]])
            if exact:
                out[m["model_id"]] = Key(emake, exact, True, "", [], None)
                continue
            p = place_model(m["model"], models)
            if p:
                out[m["model_id"]] = Key(emake, p.model, False, p.trim, p.subs, p.track)
        except Exception:
            db.rollback()
            continue
    return out


class PlanIn(BaseModel):
    product_ids: list[int] = Field(min_length=1, max_length=60)


@router.post("/plan")
def plan(body: PlanIn, db: Session = Depends(get_db)):
    out = []
    for pid in body.product_ids:
        p = db.execute(text("select id, title, manufacturer_part_number as mpn, is_universal, fitment_exempt from products where id = :p"), {"p": pid}).first()
        if not p:
            continue
        ms, no_year = _machines(_fitment_rows(db, pid))
        titles = [_norm(t) for t in _listing_titles(db, pid)]
        drafted = _drafted_models(db, pid)
        out.append({
            "id": p.id, "title": p.title, "mpn": p.mpn or "", "universal": bool(p.is_universal or p.fitment_exempt), "no_year": no_year,
            "machines": [{"model_id": m["model_id"], "make": m["make"], "model": m["model"], "years": m["years"],
                          "maybe_listed": any(_norm(f"{m['make']}{m['model']}") in t for t in titles),
                          "draft_id": drafted.get(m["model_id"])} for m in ms],
        })
    return {"products": out}


# --------------------------------------------------------------------------
# titles
# --------------------------------------------------------------------------
class TitleIn(BaseModel):
    product_id: int
    mode: str = "custom"           # "custom": the text typed for this product; "product": the product's own title
    base: str = ""
    show_mpn: bool = False
    model_ids: Optional[list[int]] = None


def _title_base(p, mode: str, base: str, show_mpn: bool) -> tuple[str, list[str]]:
    text_ = (p.title or "") if mode == "product" else (base or "")
    remove = [] if show_mpn else [p.mpn or ""]
    return text_, remove


@router.post("/titles")
def titles(body: TitleIn, db: Session = Depends(get_db)):
    p = db.execute(text("select id, title, manufacturer_part_number as mpn from products where id = :p"), {"p": body.product_id}).first()
    if not p:
        raise HTTPException(404, "That product does not exist.")
    if body.mode != "product" and not body.base.strip():
        raise HTTPException(400, "Type the title words for this product, or use the product title.")
    ms, _ = _machines(_fitment_rows(db, body.product_id))
    if body.model_ids is not None:
        ms = [m for m in ms if m["model_id"] in set(body.model_ids)]
    base, remove = _title_base(p, body.mode, body.base, body.show_mpn)
    # track lengths and lug heights are not in a title and do not split a draft, so machines that differ only by them share one title
    groups: dict[tuple, dict] = {}
    for m in ms:
        nm = parse_track(m["model"]).base
        g = groups.setdefault((str(m["make"]).lower(), _mnk(nm)), {"model_id": m["model_id"], "make": m["make"], "model": nm, "years": set(), "n": 0})
        g["years"].update(m["years"])
        g["n"] += 1
        g["model_id"] = min(g["model_id"], m["model_id"])
    out = []
    for g in groups.values():
        t, notes = build_title(g["make"], g["model"], sorted(g["years"]), base, remove)
        if g["n"] > 1:
            notes = notes + [f"{g['n']} machines (track lengths or lug heights) share this title and one draft."]
        out.append({"model_id": g["model_id"], "make": g["make"], "model": g["model"], "title": t, "length": len(t), "notes": notes})
    return {"titles": out, "machines": len(ms)}


# --------------------------------------------------------------------------
# the mold
# --------------------------------------------------------------------------
class MoldIn(BaseModel):
    item_id: Optional[str] = None    # an eBay listing (active, ended, ...) in the store
    copy_id: Optional[int] = None    # or a draft that already has its store and category


def _settings_from_extras(ex: dict) -> dict:
    s = {k: ex.get(k) or ({} if k in ("shipping", "returns") else [] if k in ("payment_methods", "ship_to") else "") for k in _COPIED}
    s["best_offer"] = bool(ex.get("best_offer"))
    s["condition_id"] = ex.get("condition_id") or ""
    s["site"] = ex.get("site") or ""
    return s


def _load_mold(db: Session, store: str, mold: MoldIn) -> tuple[str, dict, str]:
    """(store key, settings copied onto every draft, the mold's item number). Read from eBay once, then reused for MOLD_TTL seconds."""
    row = _store_row(db, store)
    if mold.copy_id:
        key = (row.store.lower(), f"c{mold.copy_id}")
    elif mold.item_id and ITEM_RE.fullmatch(mold.item_id.strip()):
        key = (row.store.lower(), mold.item_id.strip())
    else:
        raise HTTPException(400, "Pick a listing or draft to use as the mold.")
    hit = _mold_cache.get(key)
    if hit and time.time() - hit[0] < MOLD_TTL:
        return row.store, hit[1], hit[2]
    if mold.copy_id:
        r = db.execute(text("select store, status, data from ebay_listing_copies where id = :i"), {"i": mold.copy_id}).first()
        if not r:
            raise HTTPException(404, "That draft no longer exists.")
        if (r.store or "").lower() != row.store.lower():
            raise HTTPException(409, f"That draft is for store {r.store or '(none)'}, not {row.store}.")
        d = r.data or {}
        if not d.get("category_id"):
            raise HTTPException(409, "That draft has no category yet. Open it and choose its store first, or pick a listing instead.")
        settings = {k: d.get(k) or ({} if k in ("shipping", "returns") else [] if k in ("payment_methods", "ship_to") else "") for k in _COPIED}
        settings.update({"best_offer": bool(d.get("best_offer")), "condition_id": d.get("condition_id") or "", "site": d.get("site") or ""})
        item = ""
    else:
        item = mold.item_id.strip()
        src = _read_item(db, row.store, item)
        if src["has_variations"] or src["listing_type"] not in ("FixedPriceItem", "StoresFixedPrice"):
            raise HTTPException(409, f"Item {item} has variations or is not fixed price, so it cannot be a mold.")
        ex = _extras(db, row.store, item)
        if not ex["category_id"]:
            raise HTTPException(409, f"Item {item} has no category.")
        if _terms_problem(ex):
            raise HTTPException(409, f"Item {item} uses calculated shipping, so it cannot be a mold.")
        if not _has_profiles(ex) and not _has_terms(ex):
            raise HTTPException(409, f"Item {item} has no shipping services and return rules (and no business policies).")
        settings = _settings_from_extras(ex)
    _mold_cache[key] = (time.time(), settings, item)
    return row.store, settings, item


# --------------------------------------------------------------------------
# making the drafts
# --------------------------------------------------------------------------
class ShipIn(BaseModel):
    """Shipping prices for every draft of the batch. The first shipping service is always made free. A price left blank means the service
    is not offered on the drafts."""
    priority: str = ""
    priority_extra: str = ""
    express: str = ""
    express_extra: str = ""


def _apply_ship(settings: dict, ship: ShipIn) -> tuple[dict, list[str]]:
    """A copy of the mold's settings with the first shipping service free and the Priority and Express prices set (or removed)."""
    out = copy.deepcopy(settings)
    sh = out.get("shipping") or {}
    services = [dict(o) for o in (sh.get("services") or [])]
    if not services:
        return settings, ["The mold has no shipping services, so the shipping prices could not be set. Pick a mold with shipping services."]
    first = services[0]
    first["free"], first["cost"], first["additional"] = True, "0.00", ""
    kept = [first]
    for o in services[1:]:
        name = str(o.get("service") or "").lower()
        if "express" in name:
            cost, extra = ship.express, ship.express_extra
        elif "priority" in name:
            cost, extra = ship.priority, ship.priority_extra
        else:
            kept.append(o)
            continue
        if not str(cost or "").strip():
            continue                                   # blank price: this service is not offered
        o["free"] = False
        o["cost"] = str(_money(str(cost)))
        o["additional"] = str(_money(str(extra))) if str(extra or "").strip() else ""
        kept.append(o)
    for i, o in enumerate(kept, 1):
        o["priority"] = str(i)
    sh["services"] = kept
    out["shipping"] = sh
    out["inline_terms"] = True                         # prices changed here go on the listing itself, not a business policy
    return out, []


class ShipQuoteIn(BaseModel):
    product_id: int
    zone: int = Field(8, ge=1, le=9)
    margin: float = Field(1.0, ge=0, le=100)
    percent: float = Field(0.0, ge=0, le=500)      # added to each service above the free one (25 = the upgrade costs 25% more)


@router.post("/ship-quote")
def ship_quote(body: ShipQuoteIn, db: Session = Depends(get_db)):
    """The Priority and Express prices for ONE product, worked out from its own weight and box size (see app/ship_rates.py)."""
    from app import ship_rates
    return ship_rates.quote(db, body.product_id, body.zone, body.margin, body.percent)


@router.get("/ship-rates")
def ship_rates_status(db: Session = Depends(get_db)):
    from app import ship_rates
    return ship_rates.status(db)


class RatesIn(BaseModel):
    pdf_b64: Optional[str] = Field(None, max_length=40_000_000)
    text: Optional[str] = Field(None, max_length=4_000_000)


@router.post("/ship-rates/import")
def ship_rates_import(body: RatesIn, db: Session = Depends(get_db)):
    """Load USPS's price list (Notice 123) as a PDF or as pasted text. Nothing changes unless all three services come out complete."""
    from app import ship_rates
    if not body.pdf_b64 and not (body.text or "").strip():
        raise HTTPException(422, "Send the Notice 123 PDF (or its text).")
    try:
        r = ship_rates.load_notice(db, body.pdf_b64, body.text)
    except ValueError as e:
        raise HTTPException(422, str(e))
    return {**r, **ship_rates.status(db)}


def compat_for_members(db: Session, product_id: int, category_id: str, members: list[dict], keys: dict, primary: Optional[dict], row_note: str = "") -> tuple[list[dict], list[str]]:
    """The compatibility rows of ONE draft: only the machines of this draft (`members`), each sent as the eBay model it was folded into, with its track
    length as the Submodel when eBay lists it; a machine eBay cannot place is sent under its name without the track length. Never raises."""
    from app.ebay_vocab import convert_with_ebay
    use_rows = []
    for x in members:
        kx = keys.get(x["model_id"])
        if x is primary or (kx and kx[2]):
            use_rows += list(x["rows"])
        elif kx:
            pid_ = primary["model_id"] if primary else x["model_id"]
            soft = "|".join(kx.subs) if kx.subs else None
            use_rows += [type("R", (), {**dict(r._mapping), "model_id": pid_, "make": kx[0], "model": kx[1], "soft_sub": soft})() for r in x["rows"]]
        else:
            pt = parse_track(x["model"])
            soft = "|".join(pt.subs) if pt.subs else None
            use_rows += [type("R", (), {**dict(r._mapping), "model": pt.base, "soft_sub": soft})() for r in x["rows"]]
    compat, cnotes = [], []
    try:
        compat, cnotes = convert_with_ebay(db, product_id, category_id, rows=use_rows, row_note=row_note)
    except Exception as e:
        db.rollback()
        cnotes = [f"eBay's vehicle list could not be read: {getattr(e, 'detail', None) or getattr(e, 'message', None) or e}"]
    return compat[:MAX_COMPAT_ROWS], list(dict.fromkeys(cnotes))    # the machines of one draft share a name here, so their notes can repeat


def remake_draft_compat(db: Session, product_id: int, category_id: str, model_ids: list[int], row_note: str = "") -> tuple[list[dict], list[str]]:
    """A batch draft's compatibility rows made again for another category: still only the machines this draft was made for, not the product's
    whole fitment."""
    machines, _ = _machines(_fitment_rows(db, product_id))
    members = [m for m in machines if m["model_id"] in set(model_ids)]
    if not members:
        return [], ["The machines this draft was made for are no longer in the product's fitment, so no compatibility rows were made."]
    keys = _ebay_group_keys(db, str(category_id), members) if category_id else {}
    exact = [x for x in members if keys.get(x["model_id"], (0, 0, False, ""))[2]]
    return compat_for_members(db, product_id, category_id, members, keys, exact[0] if exact else None, row_note)


class CreateIn(BaseModel):
    product_id: int
    store: str
    mold: MoldIn
    mode: str = "custom"
    base: str = ""
    show_mpn: bool = False
    model_ids: list[int] = Field(min_length=1, max_length=MAX_PER_CALL)
    ship_prices: Optional[ShipIn] = None
    selected: Optional[list[int]] = Field(default=None, max_length=2000)   # every machine chosen in all the calls, so trims fold into the same draft whichever call they are in
    batch_id: Optional[str] = None
    compat_note: str = Field(default="", max_length=500)   # put in the Notes column of every compatibility row ("Extends to rear seat.")


@router.post("/create")
def create(body: CreateIn, db: Session = Depends(get_db), user: AuthUser = Depends(require_admin)):
    j = db.execute(text("select to_jsonb(p) as j from products p where p.id = :p"), {"p": body.product_id}).scalar()
    if not j:
        raise HTTPException(404, "That product does not exist.")
    if j.get("is_universal") or j.get("fitment_exempt"):
        raise HTTPException(409, "This product is universal or exempt from fitment, so it has no machines to make listings for.")
    if body.mode != "product" and not body.base.strip():
        raise HTTPException(400, "Type the title words for this product, or use the product title.")
    photos = _photos_of(db, body.product_id)
    if not photos:
        raise HTTPException(409, "The product has no photos yet. eBay needs at least one.")
    store, settings, mold_item = _load_mold(db, body.store, body.mold)
    ship_warn: list[str] = []
    if body.ship_prices:
        settings, ship_warn = _apply_ship(settings, body.ship_prices)

    brand = _brand_for(db, body.product_id)
    _remember_brand(db, body.product_id, brand)
    mpn = (j.get("manufacturer_part_number") or "").strip() if body.show_mpn else ""
    specifics = _specifics_of(db, body.product_id, brand, mpn, body.show_mpn)
    description = (j.get("description") or "").strip()
    price = ""
    if j.get("list_price") is not None:
        try:
            price = str(_money(str(j["list_price"])))
        except HTTPException:
            price = ""
    dropship = bool(db.execute(text("select exists (select 1 from product_kit_parts k where k.product_id = :p and k.supplier_item_id is not null)"),
                               {"p": body.product_id}).scalar())
    base, remove = _title_base(type("P", (), {"title": j.get("title"), "mpn": j.get("manufacturer_part_number")}), body.mode, body.base, body.show_mpn)
    batch_id = body.batch_id or uuid.uuid4().hex[:12]
    seen_titles: dict[str, int] = {}               # titles of THIS PRODUCT's drafts in this batch: the same title twice is a duplicate listing
    try:                                           # (two products fitting the same machine make the same title on purpose, so other products do not count)
        for r in db.execute(text("select id, data->>'title' as t from ebay_listing_copies where data->>'batch_id' = :b and product_id = :p and status = 'draft'"),
                            {"b": batch_id, "p": body.product_id}).all():
            if r.t:
                seen_titles[" ".join(r.t.lower().split())] = int(r.id)
    except Exception:
        db.rollback()
    category_id = settings.get("category_id")
    machines, _ = _machines(_fitment_rows(db, body.product_id))
    want = set(body.model_ids)
    drafted = _drafted_models(db, body.product_id)

    created, skipped, failed = [], [], []
    no_fits_line = False
    # Machines eBay does not list by name (a trim like "GSX 600 Limited", a track length like "Summit 800 X 151") are folded into the draft
    # of the eBay model they start with (or whose words they contain): the compat rows only use what eBay lists, and the machines are named
    # in the description. Machines eBay cannot place at all share a draft when they differ only by track length or lug height.
    chosen = [m for m in machines if m["model_id"] in (set(body.selected or []) | want)]
    keys = _ebay_group_keys(db, str(category_id or ""), chosen) if category_id else {}
    groups: dict[tuple, list[dict]] = {}
    for m in chosen:
        k = keys.get(m["model_id"])
        groups.setdefault(("e", k[0].lower(), k[1].lower(), k[3].lower()) if k else ("m", str(m["make"]).lower(), _mnk(parse_track(m["model"]).base)), []).append(m)
    for gk, members in groups.items():
        anchor = min(x["model_id"] for x in members)
        if anchor not in want:
            continue                         # another call makes this draft
        k = keys.get(members[0]["model_id"])
        exact = [x for x in members if keys.get(x["model_id"], (0, 0, False, ""))[2]]
        primary = exact[0] if exact else None
        others = [x for x in members if x is not primary]
        trim = k[3] if k else ""
        make = primary["make"] if primary else (k[0] if k else members[0]["make"])
        # a trim is part of the title ("MXZ 600 X-RS"), in eBay's spelling of the model; track lengths only go in the description
        model = primary["model"] if primary else ((f"{k[1]} {trim}".strip()) if k else parse_track(members[0]["model"]).base)
        years = sorted({y for x in members for y in x["years"]})
        name = f"{make} {model}" + (f" (+{len(others)} more)" if others and primary else f" ({len(members)} machines)" if len(members) > 1 else "")
        hit = [drafted[x["model_id"]] for x in members if x["model_id"] in drafted]
        if hit:
            skipped.append({"model": name, "reason": "already has a draft", "copy_id": hit[0]})
            continue
        try:
            title, tnotes = build_title(make, model, years, base, remove)
            if len(members) > 1:
                ordered = ([primary] if primary else []) + sorted(others, key=lambda x: str(x["model"]).lower())
                line = ", ".join(f"{years_line(x['years'])} {x['make']} {x['model']}" for x in ordered)
            else:
                line = f"{years_line(members[0]['years'])} {members[0]['make']} {members[0]['model']}"
            desc, found = swap_fit_line(description, line)
            notes = list(tnotes)
            if len(members) > 1:
                own = {_mnk(f"{x['make']} {x['model']}") for x in ([primary] if primary else [])}
                extra = []
                for x in others:
                    nm = f"{x['make']} {x['model']}"
                    if _mnk(nm) not in own:                        # a machine saved twice under the same name is named once
                        own.add(_mnk(nm))
                        extra.append(nm)
                if not extra:
                    pass
                elif primary or k:
                    notes.append(f"Also covers {', '.join(extra)} (the same machine with another track length or spelling), named in the description.")
                else:
                    notes.append(f"One draft for {len(members)} machines that differ only by track length or lug height: {', '.join(extra)}. They are named in the description.")
            dup = seen_titles.get(" ".join(title.lower().split()))
            if dup:
                notes.append(f"Same title as draft #{dup} for this product in this batch. Check it is not the same listing twice.")
            if k and not k[2] and _mnk(f"{make} {model}") != _mnk(f"{k[0]} {k[1]}"):      # say nothing when the name is the same
                notes.append(f"eBay's list has no entry for {make} {model}, so the compatibility rows are for {k[0]} {k[1]}.")
            if not description:
                desc = f"<p>{title}</p><div><b>Fits:</b> {line}</div>"
            elif not found:
                desc = add_fit_line(description, line)
                no_fits_line = True
            compat, cnotes = compat_for_members(db, body.product_id, category_id, members, keys, primary, body.compat_note)
            if not compat:
                notes.append(f"No compatibility rows. The description's Fits line names {line}, so buyers can still see what it fits.")
            data = {
                **settings,
                "title": title, "description": desc, "price": price, "sku": (j.get("custom_label_sku") or "").strip(),
                "photos": photos, "original_photos": photos, "item_specifics": specifics,
                "condition_id": condition_id(j.get("condition")) or settings.get("condition_id") or "", "condition_note": "",
                "compat": compat, "compat_notes": cnotes + notes, "compat_edited": True,
                "brand": brand, "mpn": mpn, "show_mpn": bool(body.show_mpn), "dropship": dropship,
                "product_category_id": j.get("category_id"), "model_item_id": mold_item,
                "best_offer_accept": "", "best_offer_decline": "",
                "batch_id": batch_id, "batch_reviewed": False, "machine_model_id": anchor,
                "machine_model_ids": [x["model_id"] for x in members],
                "machine": {"make": make, "model": model, "years": years},
            }
            new_id = db.execute(
                text("insert into ebay_listing_copies (store, source_item_id, product_id, status, data, created_by) "
                     "values (:s, '', :p, 'draft', cast(:d as jsonb), :u) returning id"),
                {"s": store, "p": body.product_id, "d": json.dumps(data), "u": user.email or user.user_id},
            ).scalar()
            db.commit()
            seen_titles[" ".join(title.lower().split())] = int(new_id)
            created.append({"copy_id": new_id, "model": name, "title": title, "compat_rows": len(compat), "notes": cnotes + notes})
        except HTTPException:
            raise
        except Exception as e:
            db.rollback()
            log.exception("batch draft failed for product %s, %s", body.product_id, name)
            msg = str(e.__cause__ or e)[:200]
            failed.append({"model": name, "error": msg + (f" {NO_TABLE}" if "ebay_listing_copies" in msg else "")})
    warnings = ship_warn + ([] if price else ["The product has no price. Enter one on each draft."]) \
        + (["The model listing's description has no Fits line, so one was added to each draft."] if no_fits_line else [])
    return {"batch_id": batch_id, "created": created, "skipped": skipped, "failed": failed, "warnings": warnings}


# --------------------------------------------------------------------------
# review
# --------------------------------------------------------------------------
@router.get("/batches")
def batches(db: Session = Depends(get_db)):
    try:
        rows = db.execute(
            text("select data->>'batch_id' as b, count(*) as n, "
                 "count(*) filter (where data->>'batch_reviewed' = 'true') as reviewed, "
                 "count(*) filter (where status <> 'draft') as listed, max(updated_at) as last "
                 "from ebay_listing_copies where data->>'batch_id' is not null group by 1 order by max(updated_at) desc limit 20")).all()
    except Exception:
        db.rollback()
        return {"batches": []}
    return {"batches": [{"batch_id": r.b, "drafts": int(r.n), "reviewed": int(r.reviewed), "listed": int(r.listed),
                         "last": r.last.isoformat() if r.last else None} for r in rows]}


@router.get("/batch/{batch_id}")
def batch(batch_id: str, db: Session = Depends(get_db)):
    rows = db.execute(
        text("select c.id, c.status, c.store, c.new_item_id, c.product_id, p.title as product_title, c.data->>'title' as title, c.data->>'price' as price, "
             "coalesce(jsonb_array_length(case when jsonb_typeof(c.data->'compat') = 'array' then c.data->'compat' else cast('[]' as jsonb) end), 0) as compat_rows, "
             "c.data->'compat_notes' as notes, c.data->'machine' as machine, c.data->>'batch_reviewed' as reviewed, "
             "c.data->>'category_id' as category_id, c.data->>'category_name' as category_name "
             "from ebay_listing_copies c left join products p on p.id = c.product_id "
             "where c.data->>'batch_id' = :b order by p.title, c.data->'machine'->>'make', c.data->'machine'->>'model'"), {"b": batch_id}).all()
    if not rows:
        raise HTTPException(404, "No drafts were found for that batch.")
    return {"batch_id": batch_id, "drafts": [
        {"id": r.id, "status": r.status, "store": r.store, "new_item_id": r.new_item_id, "product_id": r.product_id,
         "product_title": r.product_title, "title": r.title or "", "price": r.price, "compat_rows": int(r.compat_rows or 0),
         "notes": r.notes if isinstance(r.notes, list) else [], "machine": r.machine, "reviewed": r.reviewed == "true",
         "category_id": r.category_id or "", "category_name": r.category_name or ""} for r in rows]}


class IdsIn(BaseModel):
    copy_ids: list[int] = Field(min_length=1, max_length=500)
    reviewed: bool = True


@router.post("/batch/{batch_id}/reviewed")
def mark_reviewed(batch_id: str, body: IdsIn, db: Session = Depends(get_db)):
    r = db.execute(
        text("update ebay_listing_copies set data = jsonb_set(data, '{batch_reviewed}', to_jsonb(cast(:r as boolean))), updated_at = now() "
             "where id = any(cast(:ids as bigint[])) and data->>'batch_id' = :b and status = 'draft'"),
        {"r": body.reviewed, "ids": body.copy_ids, "b": batch_id})
    db.commit()
    return {"updated": r.rowcount}


def _remaining(db: Session, batch_id: str) -> int:
    return int(db.execute(text("select count(*) from ebay_listing_copies where data->>'batch_id' = :b"), {"b": batch_id}).scalar() or 0)


@router.post("/batch/{batch_id}/delete")
def delete_drafts(batch_id: str, body: IdsIn, db: Session = Depends(get_db)):
    r = db.execute(
        text("delete from ebay_listing_copies where id = any(cast(:ids as bigint[])) and data->>'batch_id' = :b and status = 'draft'"),
        {"ids": body.copy_ids, "b": batch_id})
    db.commit()
    return {"deleted": r.rowcount, "remaining": _remaining(db, batch_id)}


@router.post("/batch/{batch_id}/delete-all")
def delete_batch(batch_id: str, db: Session = Depends(get_db)):
    """Throw the whole batch away: every draft still in draft status. Anything already listed on eBay is left alone."""
    r = db.execute(
        text("delete from ebay_listing_copies where data->>'batch_id' = :b and status = 'draft'"), {"b": batch_id})
    db.commit()
    return {"deleted": r.rowcount, "remaining": _remaining(db, batch_id)}


class BatchCategoryIn(BaseModel):
    copy_ids: list[int] = Field(min_length=1, max_length=50)   # the page sends these in small groups: each draft's compatibility table is made again
    category_id: str
    category_name: str = ""
    tree: str = "0"


@router.post("/batch/{batch_id}/category")
def batch_category(batch_id: str, body: BatchCategoryIn, db: Session = Depends(get_db), user: AuthUser = Depends(require_admin)):
    """One eBay category for several drafts of this batch. Each draft gets exactly what the single-draft category picker gives it
    (site, and its compatibility table made again from its own machine). A draft that cannot take it is reported and the rest go on."""
    from app.ebay_copy import _row
    from app.ebay_newdraft import apply_category, check_category_choice
    ok: list[dict] = []
    failed: list[dict] = []
    for cid in dict.fromkeys(body.copy_ids):
        try:
            r = _row(db, cid)
            if (r.data or {}).get("batch_id") != batch_id:
                raise HTTPException(409, "This draft is not in this batch.")
            clean = check_category_choice(r, body.category_id, body.tree)
            res = apply_category(db, r, clean, body.category_name, body.tree)
            ok.append({"id": cid, "note": res["compat_note"]})
        except HTTPException as e:
            db.rollback()
            failed.append({"id": cid, "error": str(e.detail)})
        except Exception as e:
            db.rollback()
            failed.append({"id": cid, "error": str(e)})
    return {"changed": len(ok), "failed": failed, "notes": [x["note"] for x in ok]}
