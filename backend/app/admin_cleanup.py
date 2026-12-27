"""
Parts clean-up: merge duplicate products into ONE website product.

Mounted at /admin/cleanup/* (owner/admin only). The flow the page follows:

  1. GET  /admin/cleanup/search?q=tusk 1.8 bar      find candidate duplicates
  2. POST /admin/cleanup/preview                    read-only report + proposed fitment.
                                                    NOTHING is written. Cancel = just stop here.
  3. POST /admin/cleanup/merge                      the commit. One database transaction:
                                                    all of it happens or none of it does.
  4. GET  /admin/cleanup/log                        who merged what, and when
  5. GET  /admin/cleanup/unmerge/{id}/preview       read-only: what undoing a merge would put back
     POST /admin/cleanup/unmerge/{id}               the undo (one transaction), from the snapshot in part_merge_log
     GET  /admin/cleanup/price-differences          past merges that combined products with different prices

What a merge does (and does not do):
  * eBay links (channel_listings) are MOVED to the surviving product - never deleted.
  * Sales history, inventory ledger rows, purchase-order lines (and their receiving history), eBay and website
    order lines and live stock holds are MOVED too.
  * Fitment of the survivor is set to exactly the list the person verified.
  * Stock is NOT summed: every duplicate listing was counting the same shelf, so the person
    must type the real quantity. A ledger 'Adjustment' row records the change.
  * Every eBay listing involved (the kept product's and the duplicates') is first copied into
    ebay_listings (title, price, condition, description, item specifics, compatible vehicles,
    photo rows, custom label) keyed by eBay item id and store, so the listing can still be edited
    later. Those rows follow the part to the survivor.
  * If the kept product has no description, the fullest description among the duplicates is copied onto it (like photos).
  * (Later) /blank-descriptions and /fill-descriptions fill blank descriptions, conditions and item specifics from their live eBay listings (read only).
  * The other products are deleted, after a full snapshot is saved in part_merge_log.
  * If anything unexpected is found (an unknown table pointing at products, changed data
    since the preview, a count that doesn't add up) the merge refuses or rolls back.
"""
import hashlib
import json
import math
import re
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.admin_catalog import finish
from app.auth import AuthUser, require_admin
from app.database import get_db
from app.skus import shelf_code_for
from app.ebay_oauth import MAIN_STORE
from app.skus import PLACEHOLDER_SKU, clean_ebay_item_id

router = APIRouter(prefix="/cleanup", tags=["admin-cleanup"], dependencies=[Depends(require_admin)])

MAX_MERGE = 1500  # products merged in one go (the biggest duplicate family is ~900)

# Tables that point at products and whose rows must FOLLOW the part to the survivor.
MOVE_TABLES = {
    "channel_listings",
    "ebay_listings",          # each eBay listing's own saved data; follows the part to the survivor
    "inventory_transactions",
    "sales_transactions",
    "purchase_order_lines",
    "po_lines",               # the current purchase orders' lines (open, received or cancelled POs)
    "po_line_receipts",       # receiving history of those lines
    "po_receiving_issues",    # short / over / not-on-PO records
    "ebay_order_lines",       # eBay order lines (history, and ones still waiting to be picked)
    "order_items",            # website order lines
    "stock_reservations",     # live holds follow the part, so an order waiting to be picked keeps its hold
    "product_barcodes",       # scanning an old label still finds the kept part
    "inventory_batch_lines",  # receiving / shipping history follows the part
    "supplier_product_links", # "this catalog part has a product": now the kept one, so it isn't made again (saved for unmerge)
}
# Tables whose rows are only descriptions of the deleted duplicates; they go with the product.
DROP_TABLES = {
    "product_fitment",
    "product_photos",
    "product_item_specifics",
    "fitment_parse_review",
    "category_assignment_review",
    "product_kit_parts",       # what a part is made of / sourced from; handled in the merge (see "kit parts" step)
}

# Where the part number lives (it is not in products.manufacturer_part_number).
_PN_NAMES = (
    "'Manufacturer Part Number','Wiseco Piston Part #','Wiseco Piston Part Number',"
    "'Wiseco Piston Kit Part #','Wiseco Part Number','HiFloFiltro Part Number'"
)
_PN_SUBQUERY = f"""
  (select (array_agg(s.value order by case s.name
            when 'Manufacturer Part Number' then 1 when 'Wiseco Piston Part #' then 2
            when 'Wiseco Piston Part Number' then 3 when 'Wiseco Piston Kit Part #' then 4
            when 'Wiseco Part Number' then 5 else 6 end))[1]
   from product_item_specifics s
   where s.product_id = p.id and s.name in ({_PN_NAMES}))
"""

_STATE_SQL = f"""
select p.id, p.ebay_item_id, p.custom_label_sku, p.title, p.list_price, p.quantity_on_hand, p.is_published, p.is_active,
       p.is_universal, p.category_id, p.part_manufacturer_id, p.updated_at,
       (select count(*) from channel_listings cl where cl.product_id = p.id)       as listing_count,
       (select count(*) from product_fitment pf where pf.product_id = p.id)        as fitment_count,
       (select count(*) from product_photos pp where pp.product_id = p.id)         as photo_count,
       (select count(*) from sales_transactions s where s.product_id = p.id)       as sales_count,
       (select count(*) from inventory_transactions it where it.product_id = p.id) as inventory_tx_count,
       ((select count(*) from purchase_order_lines pol where pol.product_id = p.id)
        + (select count(*) from po_lines pl where pl.product_id = p.id))       as po_line_count,
       (select array_agg(cl.external_id order by cl.id) from channel_listings cl
         where cl.product_id = p.id)                                                as ebay_item_ids,
       (select coalesce(sum(l.merged_count), 0) from part_merge_log l
         where l.survivor_product_id = p.id)                                        as prior_merges,
       {_PN_SUBQUERY}                                                               as part_number
from products p
where p.id = any(cast(:ids as bigint[]))
order by p.id
"""


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------
def _load(db: Session, ids: list[int]):
    return db.execute(text(_STATE_SQL), {"ids": ids}).all()


def _fingerprint(rows) -> str:
    """Changes if ANY involved product is edited, re-listed, re-stocked or re-fitted
    between the preview and the commit."""
    payload = [
        [
            r.id,
            r.updated_at.isoformat() if r.updated_at else None,
            r.quantity_on_hand,
            r.listing_count,
            r.fitment_count,
            r.sales_count,
            r.inventory_tx_count,
            r.po_line_count,
            r.photo_count,
        ]
        for r in rows
    ]
    return hashlib.sha256(json.dumps(payload).encode()).hexdigest()


def _norm_label(v) -> str:
    return (v or "").strip().upper()


def _label_mismatches(rows, survivor_id: int) -> list:
    """Ticked products whose custom label SKU is set and is NOT exactly the kept part's label.
    (A product with no label at all is not counted: it has nothing to disagree with.)"""
    keep = next((r for r in rows if r.id == survivor_id), None)
    keep_label = _norm_label(keep.custom_label_sku) if keep else ""
    return [r for r in rows if r.id != survivor_id and _norm_label(r.custom_label_sku) not in ("", keep_label)]


def _label_block_message(rows, survivor_id: int) -> Optional[str]:
    """HARD RULE: every ticked product must have the kept part's exact custom label SKU.
    Returns the reason the merge is refused, or None when it is fine."""
    bad = _label_mismatches(rows, survivor_id)
    if not bad:
        return None
    keep = next((r for r in rows if r.id == survivor_id), None)
    keep_label = (keep.custom_label_sku or "").strip() if keep else ""
    counts: dict[str, int] = {}
    for r in bad:
        k = (r.custom_label_sku or "").strip()
        counts[k] = counts.get(k, 0) + 1
    shown = ", ".join(f"{k} (x{n})" for k, n in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[:5])
    more = f" and {len(counts) - 5} more" if len(counts) > 5 else ""
    return (
        f"Only products with the SAME custom label SKU can be merged. The kept part's label is "
        f"{keep_label or 'empty'}, but {len(bad)} ticked product{'s' if len(bad) != 1 else ''} "
        f"{'has' if len(bad) == 1 else 'have'} a different one: {shown}{more}. "
        "Go back and untick them (the Exact match box helps), or make the labels match first."
    )


def _foreign_keys(db: Session) -> list[dict]:
    """Every table with a foreign key to products, found live from the database."""
    rows = db.execute(
        text(
            """
            select c.conrelid::regclass::text as tbl, a.attname as col, c.confdeltype as del_rule,
                   array_length(c.conkey, 1) as ncols
            from pg_constraint c
            join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
            where c.contype = 'f' and c.confrelid = 'public.products'::regclass
            """
        )
    ).all()
    out = []
    for r in rows:
        tbl = r.tbl.replace('"', "").removeprefix("public.")
        out.append({"table": tbl, "col": r.col, "rule": r.del_rule, "ncols": r.ncols})
    return out


def _blockers(db: Session, merged_ids: list[int]) -> tuple[list[dict], list[str]]:
    """Returns (foreign keys to handle, reasons the merge must be refused)."""
    fks = _foreign_keys(db)
    problems: list[str] = []
    for fk in fks:
        name, col = fk["table"], fk["col"]
        if not re.fullmatch(r"[a-z_][a-z0-9_]*", name) or not re.fullmatch(r"[a-z_][a-z0-9_]*", col):
            problems.append(f"Unrecognised table name '{name}' references products")
            continue
        if fk["ncols"] != 1:
            problems.append(f"Table '{name}' has a multi-column link to products")
            continue
        if name in MOVE_TABLES or name in DROP_TABLES:
            continue
        n = db.execute(
            text(f"select count(*) from {name} where {col} = any(cast(:ids as bigint[]))"),
            {"ids": merged_ids},
        ).scalar()
        if n:
            problems.append(
                f"Table '{name}' has {n} rows tied to these products and this tool doesn't know "
                "how to move them. Nothing was changed."
            )
    return fks, problems


def _models_with_years(rows) -> list[dict]:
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
        m["years"].append(
            {
                "vehicle_id": r.vehicle_id,
                "year": r.year,
                "submodel": r.submodel,
                "from_product_ids": list(r.from_products),
            }
        )
    return list(models.values())


def _category_path_fn(db: Session):
    """Returns a function: category id -> 'Parent › Child' text, for the warning details."""
    rows = db.execute(text("select id, parent_id, name from categories")).all()
    by = {r.id: r for r in rows}

    def path(cid) -> str:
        if cid is None or cid not in by:
            return "No category set"
        parts, seen, cur = [], set(), cid
        while cur is not None and cur in by and cur not in seen:
            seen.add(cur)
            parts.append(by[cur].name)
            cur = by[cur].parent_id
        return " \u203a ".join(reversed(parts))

    return path


def _brand_names(db: Session, ids: list) -> dict:
    """Brand id -> name. The brand table is found from the foreign key, and any problem just means no names."""
    ids = [i for i in ids if i is not None]
    if not ids:
        return {}
    try:
        with db.begin_nested():
            ref = db.execute(
                text(
                    """
                    select c.confrelid::regclass::text
                    from pg_constraint c
                    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
                    where c.contype = 'f' and c.conrelid = 'public.products'::regclass
                      and a.attname = 'part_manufacturer_id'
                    """
                )
            ).scalar()
            if not ref or not re.fullmatch(r'[A-Za-z0-9_".]+', ref):
                return {}
            rows = db.execute(
                text(f"select id, name from {ref} where id = any(cast(:ids as bigint[]))"), {"ids": ids}
            ).all()
            return {r.id: r.name for r in rows}
    except Exception:
        return {}


# --------------------------------------------------------------------------
# the EI- number: the kept product takes the best one of the merged group
# --------------------------------------------------------------------------
def _best_sku(products: list[dict]) -> Optional[tuple[str, int]]:
    """(sku, product id) of the lowest assigned EI- number. Catalog parts are numbered below kits and everything else
    (see sku_reserve), so lowest = the catalog part's own number."""
    got = [(str(p["sku"]), int(p["id"])) for p in products
           if re.fullmatch(r"EI-[0-9]{7}", str(p.get("sku") or "")) and p["sku"] != "EI-0000000"]
    return min(got) if got else None


def _carry_sku(db: Session, sid: int, products: list[dict]) -> Optional[str]:
    """Run AFTER the duplicates are deleted (their number is then free). Also moves the shelf barcode role and the reservation."""
    best = _best_sku(products)
    if not best or best[1] == sid:
        return None
    sku, donor = best
    args = {"p": sid, "s": sku, "d": donor, "c": shelf_code_for(sku)}
    db.execute(text("update products set sku = :s, updated_at = now() where id = :p"), args)
    # the kept part's old EIB- label still scans, but is no longer the one to print
    db.execute(text("update product_barcodes set is_auto = false where product_id = :p and kind = 'shelf' and is_auto "
                    "and code like 'EIB-%' and upper(code) <> :c"), args)
    db.execute(text("update product_barcodes set kind = 'shelf', is_auto = true where product_id = :p and upper(code) = :c"), args)
    db.execute(text("update po_receiving_issues set sku = :s where product_id = :p"), args)
    db.execute(text("update ebay_listings set sku = :s where product_id = :p and sku is not null"), args)
    if db.execute(text("select to_regclass('public.sku_reservations') is not null")).scalar():
        db.execute(text("update sku_reservations set product_id = null where product_id in (:p, :d)"), args)
        db.execute(text("update sku_reservations set product_id = :p where number = cast(substr(:s, 4) as integer)"), args)
    return sku


def _return_sku(db: Session, sid: int, snap_products: dict[int, dict]) -> None:
    """Undo _carry_sku before an unmerge puts the old products back (their number must be free first)."""
    best = _best_sku(list(snap_products.values()))
    if not best or best[1] == sid:
        return
    sku, donor = best
    now = db.execute(text("select sku from products where id = :p"), {"p": sid}).scalar()
    old = (snap_products.get(sid) or {}).get("sku")
    if now != sku or not old:
        return  # the number was never carried over (or was changed since)
    args = {"p": sid, "s": old, "d": donor, "c": shelf_code_for(sku), "o": shelf_code_for(old)}
    db.execute(text("update products set sku = :s, updated_at = now() where id = :p"), args)
    db.execute(text("update product_barcodes set is_auto = true where product_id = :p and kind = 'shelf' and upper(code) = :o"), args)
    db.execute(text("update po_receiving_issues set sku = :s where product_id = :p"), args)
    db.execute(text("update ebay_listings set sku = :s where product_id = :p and sku is not null"), args)
    if db.execute(text("select to_regclass('public.sku_reservations') is not null")).scalar():
        db.execute(text("update sku_reservations set product_id = :d where product_id = :p"), args)


# --------------------------------------------------------------------------
# 1. search
# --------------------------------------------------------------------------
# Products with a linked eBay listing whose label is exactly :label (Active listings, Inventory or the listing's own details).
_LISTING_LABEL_SQL = """
    select cl.product_id from channel_listings cl
    join (select cast(item_id as text) as item, custom_label_sku as label from ebay_report_rows
          union all select cast(item_number as text), cast(custom_label_sku as text) from ebay_label_import
          union all select cast(item_id as text), custom_label_sku from ebay_api_details) el
      on el.item = regexp_replace(cast(cl.external_id as text), '[^0-9]', '', 'g')
    where upper(btrim(el.label)) = cast(:label as text)
"""


@router.get("/search")
def search(
    q: str = Query(..., min_length=2),
    limit: int = Query(400, le=1500),
    exact: bool = Query(False, description="match the custom label SKU (or eBay item id / SKU) EXACTLY, not as part of a longer one"),
    db: Session = Depends(get_db),
):
    if exact:
        # Whole-value match only: 1032020141 will NOT find CYL008xx4419M08300xx1032020141.
        term = q.strip()
        if not term:
            raise HTTPException(400, "Type something to search for")
        params: dict = {"exact": term.upper()}
        where = (
            "(upper(btrim(coalesce(p.custom_label_sku, ''))) = cast(:exact as text) "
            "or upper(btrim(coalesce(p.ebay_item_id, ''))) = cast(:exact as text) "
            "or upper(btrim(coalesce(p.sku, ''))) = cast(:exact as text))"
        )
    else:
        words = [w for w in re.split(r"\s+", q.strip()) if w][:8]
        if not words:
            raise HTTPException(400, "Type something to search for")
        params = {f"w{i}": f"%{w}%" for i, w in enumerate(words)}
        where = " and ".join(
            f"(p.title ilike cast(:w{i} as text) or p.ebay_item_id ilike cast(:w{i} as text) or p.custom_label_sku ilike cast(:w{i} as text) or p.sku ilike cast(:w{i} as text))"
            for i in range(len(words))
        )
    # A product with no label of its own still counts when one of its linked eBay listings carries the label that was typed
    # (only one product can hold a label, so its duplicates are blank until they are merged).
    term = q.strip()
    if len(term.split()) == 1:
        params["label"] = term.upper()
        where = f"(({where}) or (btrim(coalesce(p.custom_label_sku, '')) = '' and p.id in ({_LISTING_LABEL_SQL})))"
    total = db.execute(text(f"select count(*) from products p where {where}"), params).scalar()
    rows = db.execute(
        text(
            f"""
            select p.id, p.ebay_item_id, p.custom_label_sku, p.title, p.list_price, p.quantity_on_hand, p.is_published,
                   (select count(*) from channel_listings cl where cl.product_id = p.id) as listing_count,
                   (select count(*) from product_fitment pf where pf.product_id = p.id) as fitment_count,
                   (select coalesce(sum(l.merged_count), 0) from part_merge_log l
                     where l.survivor_product_id = p.id) as prior_merges,
                   {_PN_SUBQUERY} as part_number
            from products p
            where {where}
            order by p.title, p.id
            limit :limit
            """
        ),
        {**params, "limit": limit},
    ).all()
    return {"total": total, "shown": len(rows), "items": [dict(r._mapping) for r in rows]}


@router.get("/unmerged-labels")
def unmerged_labels(limit: int = Query(1500, le=3000), db: Session = Depends(get_db)):
    """No search term. Finds custom labels that belong to two or more products where at least one of them
    was never merged (no MASTER badge). The whole label must match (ignoring case and surrounding spaces).
    A label used by only one product is never listed, and neither is a merged master that has no other
    product with the same label. A master only appears as a reference row next to an unmerged product
    that has its exact label."""
    _ensure_unmerge_table(db)  # part_unmerge_log may not exist yet on a fresh server
    rows = db.execute(
        text(
            f"""
            with lab as (
              select p.id as pid, upper(btrim(p.custom_label_sku)) as label
              from products p
              where btrim(coalesce(p.custom_label_sku, '')) <> ''
            ),
            merged as (
              -- a master = a survivor of at least one merge that has NOT since been unmerged
              select survivor_product_id as pid from part_merge_log l
              where not exists (select 1 from part_unmerge_log u where u.merge_log_id = l.id)
              group by survivor_product_id having coalesce(sum(merged_count), 0) > 0
            ),
            shared as (
              select label from lab
              group by label
              having count(*) >= 2
                 and count(*) filter (where pid not in (select pid from merged)) >= 1
            )
            select p.id, p.ebay_item_id, p.custom_label_sku, p.title, p.list_price, p.quantity_on_hand, p.is_published,
                   (select count(*) from channel_listings cl where cl.product_id = p.id) as listing_count,
                   (select count(*) from product_fitment pf where pf.product_id = p.id) as fitment_count,
                   (select coalesce(sum(l.merged_count), 0) from part_merge_log l
                     where l.survivor_product_id = p.id
                       and not exists (select 1 from part_unmerge_log u where u.merge_log_id = l.id)) as prior_merges,
                   {_PN_SUBQUERY} as part_number,
                   array[h.label] as shared_parts
            from lab h
            join shared s on s.label = h.label
            join products p on p.id = h.pid
            order by h.label, p.title, p.id
            limit :limit
            """
        ),
        {"limit": limit},
    ).all()
    items = [dict(r._mapping) for r in rows]
    # Masters are only here as reference rows (they share their exact label with an unmerged product).
    unmerged = sum(1 for d in items if not d["prior_merges"])
    return {"total": unmerged, "shown": len(items), "items": items}


@router.get("/comma-labels")
def comma_labels(limit: int = Query(1500, le=3000), db: Session = Depends(get_db)):
    """No search term. Lists EVERY product whose custom label SKU contains a comma (usually two labels typed
    into one field). Read-only."""
    rows = db.execute(
        text(
            f"""
            select p.id, p.ebay_item_id, p.custom_label_sku, p.title, p.list_price, p.quantity_on_hand, p.is_published,
                   (select count(*) from channel_listings cl where cl.product_id = p.id) as listing_count,
                   (select count(*) from product_fitment pf where pf.product_id = p.id) as fitment_count,
                   (select coalesce(sum(l.merged_count), 0) from part_merge_log l
                     where l.survivor_product_id = p.id) as prior_merges,
                   {_PN_SUBQUERY} as part_number
            from products p
            where strpos(coalesce(p.custom_label_sku, ''), ',') > 0
            order by p.custom_label_sku, p.id
            limit :limit
            """
        ),
        {"limit": limit},
    ).all()
    return {"total": len(rows), "shown": len(rows), "items": [dict(r._mapping) for r in rows]}


@router.get("/missing-labels")
def missing_labels(limit: int = Query(1500, le=3000), db: Session = Depends(get_db)):
    """No search term. Lists products that have NO custom label (empty or only spaces). Read-only."""
    where = "nullif(btrim(coalesce(p.custom_label_sku, '')), '') is null"
    total = db.execute(text(f"select count(*) from products p where {where}")).scalar() or 0
    rows = db.execute(
        text(
            f"""
            select p.id, p.ebay_item_id, p.custom_label_sku, p.title, p.list_price, p.quantity_on_hand, p.is_published,
                   (select count(*) from channel_listings cl where cl.product_id = p.id) as listing_count,
                   (select count(*) from product_fitment pf where pf.product_id = p.id) as fitment_count,
                   (select coalesce(sum(l.merged_count), 0) from part_merge_log l
                     where l.survivor_product_id = p.id) as prior_merges,
                   {_PN_SUBQUERY} as part_number
            from products p
            where {where}
            order by p.title, p.id
            limit :limit
            """
        ),
        {"limit": limit},
    ).all()
    return {"total": int(total), "shown": len(rows), "items": [dict(r._mapping) for r in rows]}


@router.get("/by-items")
def by_items(
    ids: str = Query(..., min_length=1, description="comma / space separated eBay item numbers, e.g. EBAY-178554199250"),
    db: Session = Depends(get_db),
):
    """Look up specific products by eBay item number (EBAY-178554199250 or just the number), matching the
    product's own eBay item ID or ANY eBay listing linked to it. An in-house SKU (EI-0000123) also works.
    Returns the products found plus the entries that matched nothing, so the page can say which one."""
    tokens: list[str] = []
    for t in re.split(r"[,\s;]+", ids.strip()):
        t = t.strip().upper()
        if t and t not in tokens:
            tokens.append(t)
    if not tokens:
        raise HTTPException(400, "Type at least one item number")
    if len(tokens) > 100:
        raise HTTPException(400, "Look up at most 100 item numbers at a time")

    def digits(t: str) -> str:
        return re.sub(r"[^0-9]", "", t)

    skus = [t for t in tokens if t.startswith("EI-") and t != PLACEHOLDER_SKU]
    nums = sorted({digits(t) for t in tokens if not t.startswith("EI-") and digits(t)})
    rows = db.execute(
        text(
            f"""
            select p.id, p.ebay_item_id, p.custom_label_sku, p.title, p.list_price, p.quantity_on_hand, p.is_published,
                   p.sku as in_house_sku,
                   (select count(*) from channel_listings cl where cl.product_id = p.id) as listing_count,
                   (select count(*) from product_fitment pf where pf.product_id = p.id) as fitment_count,
                   (select coalesce(sum(l.merged_count), 0) from part_merge_log l
                     where l.survivor_product_id = p.id) as prior_merges,
                   (select array_agg(cast(cl.external_id as text)) from channel_listings cl
                     where cl.product_id = p.id) as listing_ids,
                   {_PN_SUBQUERY} as part_number
            from products p
            where upper(p.sku) = any(cast(:skus as text[]))
               or regexp_replace(coalesce(p.ebay_item_id, ''), '[^0-9]', '', 'g') = any(cast(:nums as text[]))
               or exists (select 1 from channel_listings cl
                          where cl.product_id = p.id
                            and regexp_replace(cast(cl.external_id as text), '[^0-9]', '', 'g') = any(cast(:nums as text[])))
            order by p.title, p.id
            """
        ),
        {"skus": skus, "nums": nums},
    ).all()

    items = []
    seen_nums: set[str] = set()
    seen_skus: set[str] = set()
    for r in rows:
        d = dict(r._mapping)
        seen_nums.add(digits(d["ebay_item_id"] or ""))
        seen_nums.update(digits(str(e)) for e in (d.pop("listing_ids", None) or []))
        seen_skus.add(str(d.pop("in_house_sku", "")).upper())
        items.append(d)
    not_found = [
        t
        for t in tokens
        if (t.startswith("EI-") and t not in seen_skus) or (not t.startswith("EI-") and digits(t) not in seen_nums)
    ]
    return {"items": items, "not_found": not_found}


# --------------------------------------------------------------------------
# 2. preview (read-only)
# --------------------------------------------------------------------------
class PreviewIn(BaseModel):
    survivor_id: int
    product_ids: list[int] = Field(..., description="every ticked product, including the survivor")


@router.post("/preview")
def preview(body: PreviewIn, db: Session = Depends(get_db)):
    ids = sorted(set(body.product_ids))
    if body.survivor_id not in ids:
        raise HTTPException(400, "The product you keep must be one of the ticked products")
    if len(ids) < 2:
        raise HTTPException(400, "Tick at least two products to merge")
    if len(ids) - 1 > MAX_MERGE:
        raise HTTPException(400, f"Merge at most {MAX_MERGE} products at a time")
    merged_ids = [i for i in ids if i != body.survivor_id]

    rows = _load(db, ids)
    if len(rows) != len(ids):
        found = {r.id for r in rows}
        raise HTTPException(409, f"Some products no longer exist (already merged?): {sorted(set(ids) - found)[:10]}")

    _, problems = _blockers(db, merged_ids)
    label_problem = _label_block_message(rows, body.survivor_id)
    if label_problem:
        problems = [label_problem, *problems]

    fitment_rows = db.execute(
        text(
            """
            select vm.id as model_id, mk.name as make, vm.name as model, vt.slug as vehicle_type,
                   v.id as vehicle_id, v.year, v.submodel,
                   array_agg(distinct pf.product_id) as from_products
            from product_fitment pf
            join vehicles v on v.id = pf.vehicle_id
            join vehicle_models vm on vm.id = v.model_id
            join vehicle_makes mk on mk.id = vm.make_id
            left join vehicle_types vt on vt.id = vm.vehicle_type_id
            where pf.product_id = any(cast(:ids as bigint[]))
            group by vm.id, mk.name, vm.name, vt.slug, v.id, v.year, v.submodel
            order by mk.name, vm.name, v.year
            """
        ),
        {"ids": ids},
    ).all()

    by_id = {r.id: r for r in rows}
    survivor = by_id[body.survivor_id]

    cat_path = _category_path_fn(db)
    brand_name = _brand_names(db, [r.part_manufacturer_id for r in rows])

    def ref(r) -> dict:
        return {
            "id": r.id,
            "ebay_item_id": r.ebay_item_id,
            "title": r.title,
            "kept": r.id == body.survivor_id,
            "part_number": r.part_number,
            "list_price": float(r.list_price) if r.list_price is not None else None,
            "category": cat_path(r.category_id),
        }

    def groups(rs, keyfn) -> list[dict]:
        g: dict[str, list] = {}
        for r in rs:
            g.setdefault(keyfn(r), []).append(ref(r))
        # biggest group first, so the odd one out is easy to spot at the bottom
        return [{"label": k, "products": v} for k, v in sorted(g.items(), key=lambda kv: (-len(kv[1]), kv[0]))]

    details: list[dict] = []

    def warn(kind: str, text_: str, explain: str, grps: Optional[list] = None) -> None:
        details.append({"kind": kind, "text": text_, "explain": explain, "groups": grps or []})

    if len({r.category_id for r in rows}) > 1:
        warn(
            "category",
            "These products are in DIFFERENT categories. Make sure they are really the same part.",
            "Every product sits in one category on the website (for example Engine \u203a Pistons). These "
            "products are not all in the same one. Either one of them was put in the wrong category, or "
            "they are really different parts. The kept product keeps its own category: "
            f"{cat_path(survivor.category_id)}.",
            groups(rows, lambda r: cat_path(r.category_id)),
        )
    if len({r.part_manufacturer_id for r in rows}) > 1:
        warn(
            "brand",
            "These products have DIFFERENT brands set.",
            "The brand (Tusk, Wiseco, HiFlo and so on) is not the same on every product. The kept product "
            "keeps its own brand.",
            groups(rows, lambda r: brand_name.get(r.part_manufacturer_id) or ("No brand set" if r.part_manufacturer_id is None else f"Brand #{r.part_manufacturer_id}")),
        )
    prices = [float(r.list_price) for r in rows if r.list_price is not None]
    if prices and max(prices) - min(prices) > 0.005:
        warn(
            "price",
            f"Prices differ (from {min(prices):.2f} to {max(prices):.2f}). The survivor's price is kept.",
            f"The kept product's price ({float(survivor.list_price):.2f}) stays as it is and the other prices "
            "are thrown away. A big gap usually means different sizes, pack counts or kits."
            if survivor.list_price is not None
            else "The kept product has no price, so check it after the merge. Other prices are thrown away.",
            groups(rows, lambda r: f"{float(r.list_price):.2f}" if r.list_price is not None else "No price"),
        )
    def family_of(r) -> Optional[str]:
        m = re.match(r"[A-Za-z]+[0-9]+", r.part_number.upper()) if r.part_number else None
        return m.group(0) if m else None

    families = sorted({f for r in rows if (f := family_of(r))})
    if len(families) > 1:
        warn(
            "family",
            "The part numbers come from "
            f"{len(families)} different families ({', '.join(families[:6])}). "
            "Confirm these are the same physical part (e.g. same size/fit) before merging.",
            "A family is the first letters and digits of a part number (HF303 and HF204 would be HF3 and HF2). "
            "Manufacturers usually use a different family for a different size or fit, for example a different "
            "oil filter for a different engine. Open a few of the products below and compare the part numbers and "
            "titles. If they are truly the same part sold under several numbers, tick the box and carry on. If not, "
            "go back and untick the odd ones out.",
            groups(rows, lambda r: family_of(r) or "No part number on file"),
        )
    other_masters = [r for r in rows if r.id != body.survivor_id and r.prior_merges]
    if other_masters and not survivor.prior_merges:
        top = max(other_masters, key=lambda r: r.listing_count)
        warn(
            "master",
            f"Product #{top.id} is already a merged master ({top.listing_count} eBay listings). "
            "You are keeping a product that has never been merged. Usually you want to keep the master.",
            "A master is a product that earlier merges were already folded into. Keeping a different product "
            "works, but everything on the master moves across.",
            [{"label": "Merged masters", "products": [ref(r) for r in other_masters]}],
        )
    elif other_masters:
        warn(
            "master",
            f"{len(other_masters)} of the ticked products are themselves merged masters. "
            "All of their eBay listings, sales and fitment will move onto the one you keep.",
            "A master is a product that earlier merges were already folded into.",
            [{"label": "Merged masters", "products": [ref(r) for r in other_masters]}],
        )
    unpub = [r.id for r in rows if not r.is_published]
    if unpub and survivor.is_published is False:
        warn(
            "unpublished",
            "The product you are keeping is not published on the website.",
            "Customers cannot see the kept product on the website until it is published.",
            [{"label": "Kept product", "products": [ref(survivor)]}],
        )
    if any(r.is_universal for r in rows):
        warn(
            "universal",
            "At least one of these is marked universal-fit.",
            "Universal-fit means the part fits every machine. You will be asked about this on the compatible "
            "vehicles step.",
            [{"label": "Marked universal-fit", "products": [ref(r) for r in rows if r.is_universal]}],
        )
    warnings = [d["text"] for d in details]

    qtys = [r.quantity_on_hand or 0 for r in rows]
    return {
        "fingerprint": _fingerprint(rows),
        "survivor": dict(survivor._mapping),
        "survivor_is_master": bool(survivor.prior_merges),
        "merging_away": [dict(by_id[i]._mapping) for i in merged_ids],
        "totals": {
            "products_deleted": len(merged_ids),
            "ebay_listings_total": sum(r.listing_count for r in rows),
            "ebay_listings_moving": sum(by_id[i].listing_count for i in merged_ids),
            "sales_rows_moving": sum(by_id[i].sales_count for i in merged_ids),
            "inventory_rows_moving": sum(by_id[i].inventory_tx_count for i in merged_ids),
            "po_lines_moving": sum(by_id[i].po_line_count for i in merged_ids),
        },
        # NOT summed on purpose - see module docstring. The person types the real number.
        "quantity": {
            "survivor": survivor.quantity_on_hand or 0,
            "largest_single": max(qtys) if qtys else 0,
            "sum_of_all": sum(qtys),
        },
        "proposed_fitment": _models_with_years(fitment_rows),
        "proposed_is_universal": any(r.is_universal for r in rows),
        "warnings": warnings,
        "warning_details": details,
        "blockers": problems,
    }


# --------------------------------------------------------------------------
# 3. commit
# --------------------------------------------------------------------------
class MergeIn(BaseModel):
    survivor_id: int
    product_ids: list[int]
    fingerprint: str                     # from /preview; proves nothing changed since
    vehicle_ids: list[int]               # the verified final fitment of the kept product
    is_universal: bool = False
    quantity_on_hand: int = Field(..., ge=0)   # must be typed by the person
    confirm_count: int                   # must equal the number of products being deleted
    note: Optional[str] = None


@router.post("/merge")
def merge(body: MergeIn, db: Session = Depends(get_db), user: AuthUser = Depends(require_admin)):
    ids = sorted(set(body.product_ids))
    sid = body.survivor_id
    if sid not in ids:
        raise HTTPException(400, "The product you keep must be one of the ticked products")
    merged = [i for i in ids if i != sid]
    if not merged:
        raise HTTPException(400, "Nothing to merge")
    if len(merged) > MAX_MERGE:
        raise HTTPException(400, f"Merge at most {MAX_MERGE} products at a time")
    if body.confirm_count != len(merged):
        raise HTTPException(400, "Confirmation count doesn't match the number of products being merged")
    vids = sorted(set(body.vehicle_ids))
    if not vids and not body.is_universal:
        raise HTTPException(400, "The kept product needs at least one vehicle, or must be marked universal")

    try:
        # Lock every involved row so two people can't merge overlapping families at once.
        locked = db.execute(
            text("select id from products where id = any(cast(:ids as bigint[])) order by id for update"),
            {"ids": ids},
        ).all()
        if len(locked) != len(ids):
            db.rollback()
            raise HTTPException(409, "Some of these products no longer exist - someone may have just merged them. Start again.")

        rows = _load(db, ids)
        if _fingerprint(rows) != body.fingerprint:
            db.rollback()
            raise HTTPException(409, "These products changed since you previewed them. Nothing was merged - open the preview again.")

        label_problem = _label_block_message(rows, sid)
        if label_problem:
            db.rollback()
            raise HTTPException(409, label_problem)

        fks, problems = _blockers(db, merged)
        if problems:
            db.rollback()
            raise HTTPException(409, " ".join(problems))

        if vids:
            n = db.execute(
                text("select count(*) from vehicles where id = any(cast(:v as bigint[]))"), {"v": vids}
            ).scalar()
            if n != len(vids):
                db.rollback()
                raise HTTPException(400, "The fitment list contains a vehicle that doesn't exist")

        by_id = {r.id: r for r in rows}
        survivor = by_id[sid]
        qty_before = survivor.quantity_on_hand or 0

        # ---- snapshot everything that is about to be moved or deleted -------------------
        snap = db.execute(
            text(
                """
                select jsonb_build_object(
                  'products',  (select coalesce(jsonb_agg(to_jsonb(p)), jsonb_build_array())
                                  from products p where p.id = any(cast(:ids as bigint[]))),
                  'fitment',   (select coalesce(jsonb_agg(to_jsonb(pf)), jsonb_build_array())
                                  from product_fitment pf where pf.product_id = any(cast(:ids as bigint[]))),
                  'photos',    (select coalesce(jsonb_agg(to_jsonb(pp)), jsonb_build_array())
                                  from product_photos pp where pp.product_id = any(cast(:ids as bigint[]))),
                  'specifics', (select coalesce(jsonb_agg(to_jsonb(s)), jsonb_build_array())
                                  from product_item_specifics s where s.product_id = any(cast(:ids as bigint[]))),
                  'kitparts',  (select coalesce(jsonb_agg(to_jsonb(k)), jsonb_build_array())
                                  from product_kit_parts k where k.product_id = any(cast(:ids as bigint[]))),
                  'supplierlinks', (select coalesce(jsonb_agg(to_jsonb(sl)), jsonb_build_array())
                                  from supplier_product_links sl where sl.product_id = any(cast(:ids as bigint[]))),
                  'listings',  (select coalesce(jsonb_agg(jsonb_build_object(
                                    'id', cl.id, 'product_id', cl.product_id,
                                    'channel_id', cl.channel_id, 'external_id', cl.external_id)),
                                  jsonb_build_array())
                                  from channel_listings cl where cl.product_id = any(cast(:ids as bigint[])))
                )
                """
            ),
            {"ids": ids},
        ).scalar()
        snap_json = json.dumps(snap if isinstance(snap, (dict, list)) else json.loads(snap))

        log_id = db.execute(
            text(
                """
                insert into part_merge_log
                  (merged_by_user_id, merged_by_email, survivor_product_id, survivor_title,
                   merged_product_ids, merged_count, qty_before, qty_after, note, snapshot)
                values (:uid, :email, :sid, :title, cast(:merged as bigint[]), :cnt, :qb, :qa, :note,
                        cast(:snap as jsonb))
                returning id
                """
            ),
            {
                "uid": user.user_id,
                "email": user.email,
                "sid": sid,
                "title": survivor.title,
                "merged": merged,
                "cnt": len(merged),
                "qb": qty_before,
                "qa": body.quantity_on_hand,
                "note": body.note,
                "snap": snap_json,
            },
        ).scalar()

        # ---- keep each eBay listing's own data (title, price, description ...) -----------
        # The duplicates are about to be deleted; this is what keeps their listings editable.
        item_digits = sorted({re.sub(r"\D", "", r.ebay_item_id or "") for r in rows} - {""})
        db.execute(
            text(
                """
                insert into ebay_listings
                  (ebay_item_id, store, product_id, original_product_id, custom_label_sku, sku, title,
                   list_price, quantity_on_hand, condition, description, item_specifics,
                   fitment_vehicle_ids, photos, product_data, merge_log_id, source)
                select d.digits, coalesce(st.store, :main), :sid, p.id, p.custom_label_sku, sv.sku_display,
                       p.title, p.list_price, p.quantity_on_hand,
                       to_jsonb(p)->>'condition', to_jsonb(p)->>'description',
                       (select coalesce(jsonb_agg(to_jsonb(s)), '[]'::jsonb)
                          from product_item_specifics s where s.product_id = p.id),
                       (select coalesce(array_agg(pf.vehicle_id order by pf.vehicle_id), '{}'::bigint[])
                          from product_fitment pf where pf.product_id = p.id),
                       (select coalesce(jsonb_agg(to_jsonb(pp)), '[]'::jsonb)
                          from product_photos pp where pp.product_id = p.id),
                       to_jsonb(p), :log, 'merge'
                from products p
                cross join lateral (
                  select regexp_replace(coalesce(p.ebay_item_id, ''), '[^0-9]', '', 'g') as digits) d
                left join lateral (
                  select cl.store from channel_listings cl
                  where regexp_replace(cast(cl.external_id as text), '[^0-9]', '', 'g') = d.digits
                  limit 1) st on true
                join products sv on sv.id = :sid
                where p.id = any(cast(:ids as bigint[])) and d.digits <> ''
                on conflict (ebay_item_id) do update
                  set product_id = excluded.product_id, sku = excluded.sku,
                      -- a saved copy that has no description yet gets the product's, never the other way round
                      description = coalesce(nullif(btrim(ebay_listings.description), ''), excluded.description),
                      updated_at = now()
                """
            ),
            {"main": MAIN_STORE, "sid": sid, "log": log_id, "ids": ids},
        )
        saved = db.execute(
            text("select count(*) from ebay_listings where ebay_item_id = any(cast(:d as text[]))"),
            {"d": item_digits},
        ).scalar()
        if saved != len(item_digits):
            db.rollback()
            raise HTTPException(
                500,
                f"Safety check failed: only {saved} of {len(item_digits)} eBay listings could be saved "
                "before merging. Nothing was changed.",
            )

        # ---- move eBay links, sales history, inventory ledger, PO lines -----------------
        for fk in fks:
            if fk["table"] in MOVE_TABLES:
                db.execute(
                    text(
                        f"update {fk['table']} set {fk['col']} = :sid "
                        f"where {fk['col']} = any(cast(:m as bigint[]))"
                    ),
                    {"sid": sid, "m": merged},
                )

        # ---- stock: the person typed the real quantity ----------------------------------
        db.execute(
            text(
                "update products set quantity_on_hand = :q, is_universal = :u, updated_at = now() "
                "where id = :id"
            ),
            {"q": body.quantity_on_hand, "u": body.is_universal, "id": sid},
        )
        delta = body.quantity_on_hand - qty_before
        adjusted = 0
        if delta != 0:
            db.execute(
                text(
                    "insert into inventory_transactions "
                    "(product_id, transaction_type, quantity_change, reference, legacy_created_by) "
                    "values (:p, 'Adjustment', :d, :ref, :by)"
                ),
                {"p": sid, "d": delta, "ref": f"Parts clean-up merge #{log_id}", "by": user.email},
            )
            adjusted = 1

        # ---- fitment: survivor ends with exactly the verified list ----------------------
        db.execute(
            text(
                "delete from product_fitment where product_id = :pid "
                "and not (vehicle_id = any(cast(:v as bigint[])))"
            ),
            {"pid": sid, "v": vids},
        )
        if vids:
            db.execute(
                text(
                    "insert into product_fitment (product_id, vehicle_id, source) "
                    "select :pid, v.id, 'admin' from vehicles v "
                    "where v.id = any(cast(:v as bigint[])) "
                    "and not exists (select 1 from product_fitment pf "
                    "                where pf.product_id = :pid and pf.vehicle_id = v.id)"
                ),
                {"pid": sid, "v": vids},
            )
            # application notes: the kept product's own win; a blank one takes a duplicate's
            db.execute(
                text(
                    "update product_fitment k set application_note = "
                    "(select o.application_note from product_fitment o where o.vehicle_id = k.vehicle_id "
                    "and o.product_id = any(cast(:m as bigint[])) and o.application_note <> '' order by o.product_id limit 1) "
                    "where k.product_id = :pid and coalesce(k.application_note, '') = ''"
                ),
                {"pid": sid, "m": merged},
            )

        # ---- photos: if the kept product has none, adopt one duplicate's set ------------
        if survivor.photo_count == 0:
            donor = next((r.id for r in rows if r.id != sid and r.photo_count > 0), None)
            if donor:
                db.execute(
                    text("update product_photos set product_id = :sid where product_id = :d"),
                    {"sid": sid, "d": donor},
                )

        # ---- description: if the kept product has none, adopt the fullest duplicate's ----
        # (like photos above; the duplicates are deleted next, so this is the only chance to keep it)
        kept_has_desc = db.execute(
            text("select nullif(btrim(coalesce(description, '')), '') is not null from products where id = :s"),
            {"s": sid},
        ).scalar()
        if not kept_has_desc:
            donor_desc = db.execute(
                text(
                    "select id from products where id = any(cast(:m as bigint[])) "
                    "and nullif(btrim(coalesce(description, '')), '') is not null "
                    "order by length(description) desc, id limit 1"
                ),
                {"m": merged},
            ).scalar()
            if donor_desc:
                db.execute(
                    text(
                        "update products set description = (select description from products where id = :d), "
                        "updated_at = now() where id = :s"
                    ),
                    {"d": donor_desc, "s": sid},
                )

        # ---- kit parts: the kept part's own list stays as it is --------------------------
        # The duplicates have the same custom label, so the same parts; adding their rows would count each part twice
        # (stock = scarcest part / quantity). They are saved in the snapshot above, so an unmerge puts them back.
        # If the kept part has no kit parts at all, it takes the list of the duplicate that has the most.
        kept_kit = db.execute(text("select count(*) from product_kit_parts where product_id = :s"), {"s": sid}).scalar()
        if not kept_kit:
            donor_kit = db.execute(
                text(
                    "select product_id from product_kit_parts where product_id = any(cast(:m as bigint[])) "
                    "group by product_id order by count(*) desc, product_id limit 1"
                ),
                {"m": merged},
            ).scalar()
            if donor_kit:
                db.execute(text("update product_kit_parts set product_id = :s where product_id = :d"), {"s": sid, "d": donor_kit})
        db.execute(text("delete from product_kit_parts where product_id = any(cast(:m as bigint[]))"), {"m": merged})

        # ---- delete the duplicates (descriptive child rows cascade) ---------------------
        db.execute(text("delete from products where id = any(cast(:m as bigint[]))"), {"m": merged})

        # ---- the EI- number follows the group: the kept part takes the catalog part's number
        carried = _carry_sku(db, sid, json.loads(snap_json)["products"])

        # ---- verify nothing was lost BEFORE committing ----------------------------------
        def count(table: str) -> int:
            if table == "purchase_order_lines":
                # the preview's "PO lines" number counts BOTH purchase-order line tables, so the check must too
                return db.execute(
                    text(
                        "select (select count(*) from purchase_order_lines where product_id = :s) "
                        "     + (select count(*) from po_lines where product_id = :s)"
                    ),
                    {"s": sid},
                ).scalar()
            return db.execute(text(f"select count(*) from {table} where product_id = :s"), {"s": sid}).scalar()

        expected = {
            "channel_listings": sum(r.listing_count for r in rows),
            "sales_transactions": sum(r.sales_count for r in rows),
            "inventory_transactions": sum(r.inventory_tx_count for r in rows) + adjusted,
            "purchase_order_lines": sum(r.po_line_count for r in rows),
        }
        for table, want in expected.items():
            got = count(table)
            if got != want:
                db.rollback()
                raise HTTPException(
                    500,
                    f"Safety check failed on {table} (expected {want}, found {got}). "
                    "Nothing was changed.",
                )
        left = db.execute(
            text("select count(*) from products where id = any(cast(:m as bigint[]))"), {"m": merged}
        ).scalar()
        if left:
            db.rollback()
            raise HTTPException(500, "Safety check failed: duplicates still exist. Nothing was changed.")

        finish(db, refresh=True)
        return {
            "log_id": log_id,
            "survivor_id": sid,
            "products_deleted": len(merged),
            "ebay_listings_now_on_part": expected["channel_listings"],
            "listing_records_saved": saved,
            "fitment_vehicles": len(vids),
            "quantity_on_hand": body.quantity_on_hand,
            "sku_carried": carried,
        }
    except HTTPException:
        raise
    except Exception as exc:  # any surprise = full rollback
        db.rollback()
        raise HTTPException(500, f"Merge failed and was rolled back; nothing changed. ({type(exc).__name__})")


# --------------------------------------------------------------------------
# 5. unmerge: undo one merge from the snapshot saved in part_merge_log
#    Plus a read-only report of past merges that combined products with different prices.
# --------------------------------------------------------------------------
_unmerge_ready = False


def _ensure_unmerge_table(db: Session) -> None:
    """Creates the unmerge history table once per server start (it is what stops a merge being unmerged twice)."""
    global _unmerge_ready
    if _unmerge_ready:
        return
    db.execute(
        text(
            """
            create table if not exists part_unmerge_log (
              id bigserial primary key,
              created_at timestamptz not null default now(),
              merge_log_id bigint not null unique,
              unmerged_by_email text,
              restored_product_ids bigint[] not null default '{}',
              summary jsonb
            )
            """
        )
    )
    db.commit()
    _unmerge_ready = True


def _json_obj(v):
    if v is None or isinstance(v, (dict, list)):
        return v
    return json.loads(v)


def _digits(v) -> str:
    return re.sub(r"\D", "", str(v or ""))


def _insertable_columns(db: Session, table: str) -> tuple[list[str], bool]:
    """Columns of a table that can be written to (generated columns such as products.sku_display are left out),
    and whether an identity column needs OVERRIDING SYSTEM VALUE to keep its old id."""
    if not re.fullmatch(r"[a-z_][a-z0-9_]*", table):
        raise ValueError(f"bad table name {table}")
    rows = db.execute(
        text(
            "select column_name, is_generated, identity_generation from information_schema.columns "
            "where table_schema = 'public' and table_name = :t order by ordinal_position"
        ),
        {"t": table},
    ).all()
    if not rows:
        raise ValueError(f"table {table} not found")
    cols = [r.column_name for r in rows if (r.is_generated or "NEVER") != "ALWAYS"]
    if any('"' in c for c in cols):
        raise ValueError("unexpected column name")
    return cols, any((r.identity_generation or "") == "ALWAYS" for r in rows)


def _restore_rows(db: Session, table: str, rows: list[dict], *, where_sql: str = "", skip_id: bool = False) -> int:
    """Puts rows saved in a snapshot back into a table. Rows that clash with an existing row are skipped.
    skip_id=True inserts them as NEW rows (fresh ids), for rows whose old id is taken by a row that lives on."""
    if not rows:
        return 0
    cols, override = _insertable_columns(db, table)
    if skip_id:
        cols = [c for c in cols if c != "id"]
        override = False
    col_sql = ", ".join(f'"{c}"' for c in cols)
    sel_sql = ", ".join(f'r."{c}"' for c in cols)
    res = db.execute(
        text(
            f"insert into {table} ({col_sql}){' overriding system value' if override else ''} "
            f"select {sel_sql} from jsonb_populate_recordset(null::{table}, cast(:rows as jsonb)) r {where_sql} "
            "on conflict do nothing"
        ),
        {"rows": json.dumps(rows)},
    )
    return res.rowcount or 0


def _price_key(v) -> Optional[str]:
    try:
        return f"{float(v):.2f}" if v not in (None, "") else None
    except (TypeError, ValueError):
        return None


def _unmerge_plan(db: Session, log_id: int) -> dict:
    """Everything an unmerge would do, worked out from the saved snapshot and today's data. Writes nothing."""
    _ensure_unmerge_table(db)
    log = db.execute(
        text(
            "select id, created_at, merged_by_email, survivor_product_id, survivor_title, merged_product_ids, "
            "merged_count, qty_before, qty_after, note, snapshot from part_merge_log where id = :i"
        ),
        {"i": log_id},
    ).first()
    if not log:
        raise HTTPException(404, "That merge is not in the log")
    snap = _json_obj(log.snapshot) or {}
    sid = log.survivor_product_id
    restore_ids = sorted(int(i) for i in (log.merged_product_ids or []))
    problems: list[str] = []

    done = db.execute(
        text("select created_at, unmerged_by_email from part_unmerge_log where merge_log_id = :i"), {"i": log_id}
    ).first()
    if done:
        problems.append(
            f"This merge was already unmerged on {done.created_at:%Y-%m-%d %H:%M} by {done.unmerged_by_email or 'someone'}."
        )

    snap_products = {int(p["id"]): p for p in (snap.get("products") or []) if p.get("id") is not None}
    no_snapshot = [i for i in restore_ids if i not in snap_products]
    if no_snapshot:
        problems.append(
            f"The saved snapshot of this merge does not hold product(s) {no_snapshot[:10]}, so they cannot be restored."
        )

    survivor = db.execute(
        text("select id, ebay_item_id, custom_label_sku, title, list_price, quantity_on_hand from products where id = :s"),
        {"s": sid},
    ).first()
    if not survivor:
        problems.append("The kept product no longer exists (it may have been merged into another part), so this merge cannot be undone.")

    clash = [r.id for r in db.execute(text("select id from products where id = any(cast(:i as bigint[]))"), {"i": restore_ids})]
    if clash:
        problems.append(f"Product id(s) {clash[:10]} exist again, so the old products cannot be put back under those ids.")

    snap_listings = snap.get("listings") or []
    survivor_digits = {_digits((snap_products.get(sid) or {}).get("ebay_item_id"))} | {
        _digits(l.get("external_id")) for l in snap_listings if l.get("product_id") == sid
    }
    survivor_digits.discard("")

    digit_owner: dict[str, int] = {}
    for pid in restore_ids:
        digs = {_digits((snap_products.get(pid) or {}).get("ebay_item_id"))} | {
            _digits(l.get("external_id")) for l in snap_listings if l.get("product_id") == pid
        }
        digs.discard("")
        digs -= survivor_digits
        for d in digs:
            digit_owner.setdefault(d, pid)

    restore_set = set(restore_ids)
    cl_ids = [int(l["id"]) for l in snap_listings if l.get("product_id") in restore_set and l.get("id") is not None]
    movable = {
        r.id
        for r in db.execute(
            text("select id from channel_listings where id = any(cast(:c as bigint[])) and product_id = :s"),
            {"c": cl_ids, "s": sid},
        )
    }
    cl_pairs = [
        (int(l["id"]), int(l["product_id"]))
        for l in snap_listings
        if l.get("id") in movable and l.get("product_id") in restore_set
    ]

    pids = list(digit_owner.values())
    digs = list(digit_owner.keys())
    sales_by_pid: dict[int, int] = {}
    lines_by_pid: dict[int, int] = {}
    if digs:
        for tbl, target in (("sales_transactions", sales_by_pid), ("ebay_order_lines", lines_by_pid)):
            for r in db.execute(
                text(
                    f"select m.pid, count(*) as n from {tbl} t "
                    "join unnest(cast(:p as bigint[]), cast(:d as text[])) as m(pid, dig) "
                    "  on regexp_replace(coalesce(cast(t.ebay_item_id as text), ''), '[^0-9]', '', 'g') = m.dig "
                    "where t.product_id = :s group by m.pid"
                ),
                {"p": pids, "d": digs, "s": sid},
            ):
                target[r.pid] = r.n

    def snap_count(key: str, pid: int) -> int:
        return sum(1 for r in (snap.get(key) or []) if r.get("product_id") == pid)

    restoring = []
    for pid in restore_ids:
        p = snap_products.get(pid) or {}
        restoring.append(
            {
                "id": pid,
                "ebay_item_id": p.get("ebay_item_id"),
                "custom_label_sku": p.get("custom_label_sku"),
                "title": p.get("title"),
                "list_price": float(p["list_price"]) if _price_key(p.get("list_price")) else None,
                "snapshot_quantity": int(p.get("quantity_on_hand") or 0),
                "listings_returning": sum(1 for c, q in cl_pairs if q == pid),
                "sales_rows_returning": sales_by_pid.get(pid, 0),
                "order_lines_returning": lines_by_pid.get(pid, 0),
                "fitment_count": snap_count("fitment", pid),
                "photo_count": snap_count("photos", pid),
            }
        )

    price_groups: dict[str, int] = {}
    for p in snap_products.values():
        k = _price_key(p.get("list_price")) or "No price"
        price_groups[k] = price_groups.get(k, 0) + 1

    stays = {"inventory_rows": 0, "po_lines": 0, "listing_rows_not_found": len(cl_ids) - len(movable)}
    if survivor:
        stays["inventory_rows"] = db.execute(
            text("select count(*) from inventory_transactions where product_id = :s"), {"s": sid}
        ).scalar()
        stays["po_lines"] = db.execute(
            text(
                "select (select count(*) from purchase_order_lines where product_id = :s) "
                "     + (select count(*) from po_lines where product_id = :s)"
            ),
            {"s": sid},
        ).scalar()

    return {
        "log": log,
        "sid": sid,
        "snap": snap,
        "snap_products": snap_products,
        "restore_ids": restore_ids,
        "digit_owner": digit_owner,
        "cl_pairs": cl_pairs,
        "restoring": restoring,
        "survivor": dict(survivor._mapping) if survivor else None,
        "price_groups": [
            {"price": k, "products": v}
            for k, v in sorted(price_groups.items(), key=lambda kv: (kv[0] == "No price", kv[0]))
        ],
        "stays": stays,
        "problems": problems,
    }


@router.get("/unmerge/{log_id}/preview")
def unmerge_preview(log_id: int, db: Session = Depends(get_db)):
    """Read-only: what unmerging this merge would put back. Nothing is written."""
    plan = _unmerge_plan(db, log_id)
    log = plan["log"]
    surv = plan["survivor"]
    if surv and surv.get("list_price") is not None:
        surv["list_price"] = float(surv["list_price"])
    r = plan["restoring"]
    return {
        "log": {
            "id": log.id,
            "created_at": log.created_at,
            "merged_by_email": log.merged_by_email,
            "survivor_product_id": log.survivor_product_id,
            "survivor_title": log.survivor_title,
            "merged_count": log.merged_count,
            "note": log.note,
        },
        "survivor": surv,
        "restoring": r,
        "price_groups": plan["price_groups"],
        "totals": {
            "products_restored": len(r),
            "ebay_listings_returning": sum(x["listings_returning"] for x in r),
            "sales_rows_returning": sum(x["sales_rows_returning"] for x in r),
            "order_lines_returning": sum(x["order_lines_returning"] for x in r),
        },
        "stays_on_kept_part": plan["stays"],
        "blockers": plan["problems"],
    }


class UnmergeQty(BaseModel):
    product_id: int
    quantity_on_hand: int = Field(..., ge=0)


class UnmergeIn(BaseModel):
    quantities: list[UnmergeQty]      # the stock to give each restored product (typed by the person)
    confirm_count: int                # must equal the number of products being restored
    note: Optional[str] = None


@router.post("/unmerge/{log_id}")
def unmerge(log_id: int, body: UnmergeIn, db: Session = Depends(get_db), user: AuthUser = Depends(require_admin)):
    """Undo one merge. One database transaction: it all happens or none of it does.
    The deleted products come back under their old ids, each eBay listing returns to its own product, and sales and
    order lines are matched back by eBay item number. Inventory-ledger rows, purchase-order lines and barcodes cannot be
    traced to a product, so they stay on the kept product."""
    _ensure_unmerge_table(db)
    try:
        head = db.execute(text("select survivor_product_id from part_merge_log where id = :i"), {"i": log_id}).first()
        if not head:
            raise HTTPException(404, "That merge is not in the log")
        sid = head.survivor_product_id
        db.execute(text("select id from products where id = :s for update"), {"s": sid})

        plan = _unmerge_plan(db, log_id)
        if plan["problems"]:
            db.rollback()
            raise HTTPException(409, " ".join(plan["problems"]))
        restore_ids: list[int] = plan["restore_ids"]
        if not restore_ids:
            db.rollback()
            raise HTTPException(400, "This merge removed no products, so there is nothing to restore")
        if body.confirm_count != len(restore_ids):
            db.rollback()
            raise HTTPException(400, "Confirmation count doesn't match the number of products being restored")
        qty = {q.product_id: q.quantity_on_hand for q in body.quantities}
        if set(qty) != set(restore_ids) or len(body.quantities) != len(restore_ids):
            db.rollback()
            raise HTTPException(400, "Type a stock quantity for every product being restored")

        snap = plan["snap"]

        _return_sku(db, sid, plan["snap_products"])

        # ---- 1. the products themselves, under their old ids ----------------------------
        rows = []
        for pid in restore_ids:
            row = dict(plan["snap_products"][pid])
            row["quantity_on_hand"] = qty[pid]
            rows.append(row)
        made = _restore_rows(db, "products", rows)
        if made != len(restore_ids):
            db.rollback()
            raise HTTPException(500, f"Safety check failed: restored {made} of {len(restore_ids)} products. Nothing was changed.")
        db.execute(
            text("update products set updated_at = now() where id = any(cast(:i as bigint[]))"), {"i": restore_ids}
        )

        # ---- 2. their descriptive rows: fitment, photos, item specifics -------------------
        rs = set(restore_ids)
        fit = [r for r in (snap.get("fitment") or []) if r.get("product_id") in rs]
        _restore_rows(db, "product_fitment", fit, where_sql="where exists (select 1 from vehicles v where v.id = r.vehicle_id)")
        # Each restored product gets back ONLY its own fitment (the snapshot rows above); nothing is copied between
        # products. The kept product ended the merge with the combined list, so take back the vehicles that only came
        # from the restored products. What it had of its own before the merge, and anything added to it since, stays.
        snap_fit = snap.get("fitment") or []
        kept_own = {r.get("vehicle_id") for r in snap_fit if r.get("product_id") == sid}
        from_restored = {r.get("vehicle_id") for r in snap_fit if r.get("product_id") in rs}
        taken_off = sorted(v for v in (from_restored - kept_own) if v is not None)
        shared_fit = 0
        if taken_off:
            shared_fit = db.execute(
                text("delete from product_fitment where product_id = :s and vehicle_id = any(cast(:v as bigint[]))"),
                {"s": sid, "v": taken_off},
            ).rowcount
        photos = [r for r in (snap.get("photos") or []) if r.get("product_id") in rs]
        if photos:
            taken = {
                x.id
                for x in db.execute(
                    text("select id from product_photos where id = any(cast(:i as bigint[]))"),
                    {"i": [int(r["id"]) for r in photos if r.get("id") is not None]},
                )
            }
            _restore_rows(db, "product_photos", [r for r in photos if r.get("id") not in taken])
            # a photo set the kept product adopted at merge time stays with it; the restored product gets a copy
            _restore_rows(db, "product_photos", [r for r in photos if r.get("id") in taken], skip_id=True)
        specs = [r for r in (snap.get("specifics") or []) if r.get("product_id") in rs]
        _restore_rows(db, "product_item_specifics", specs)
        # kit parts of the restored products; a row whose id is taken (it moved to the kept part) comes back as a new row
        kit = [r for r in (snap.get("kitparts") or []) if r.get("product_id") in rs]
        if kit:
            taken = {
                x[0]
                for x in db.execute(
                    text("select id from product_kit_parts where id = any(cast(:i as bigint[]))"),
                    {"i": [int(r["id"]) for r in kit if r.get("id") is not None]},
                )
            }
            _restore_rows(db, "product_kit_parts", [r for r in kit if r.get("id") not in taken])
            _restore_rows(db, "product_kit_parts", [r for r in kit if r.get("id") in taken], skip_id=True)

        # ---- catalog links go back too (merges saved before this have none in their snapshot)
        for r in snap.get("supplierlinks") or []:
            if r.get("product_id") in rs:
                db.execute(
                    text(
                        "update supplier_product_links set product_id = :p "
                        "where supplier = :sup and supplier_sku = :k and product_id = :s"
                    ),
                    {"p": r["product_id"], "sup": r["supplier"], "k": r["supplier_sku"], "s": sid},
                )

        # ---- 3. eBay links go back to their own product ----------------------------------
        cl_pairs = plan["cl_pairs"]
        moved_cl = 0
        if cl_pairs:
            moved_cl = db.execute(
                text(
                    "update channel_listings cl set product_id = m.pid "
                    "from unnest(cast(:c as bigint[]), cast(:p as bigint[])) as m(clid, pid) "
                    "where cl.id = m.clid and cl.product_id = :s"
                ),
                {"c": [c for c, _ in cl_pairs], "p": [p for _, p in cl_pairs], "s": sid},
            ).rowcount
            if moved_cl != len(cl_pairs):
                db.rollback()
                raise HTTPException(409, "An eBay link changed while unmerging. Nothing was changed - open the preview again.")

        # each saved eBay listing record knows which product it came from (set by the merge itself)
        moved_el = db.execute(
            text(
                "update ebay_listings set product_id = original_product_id, updated_at = now() "
                "where merge_log_id = :m and product_id = :s and original_product_id = any(cast(:r as bigint[]))"
            ),
            {"m": log_id, "s": sid, "r": restore_ids},
        ).rowcount

        owner = plan["digit_owner"]
        pids = list(owner.values())
        digs = list(owner.keys())
        moved_sales = moved_lines = moved_holds = 0
        if digs:
            args = {"p": pids, "d": digs, "s": sid}
            # listing records the merge refreshed (so they carry another merge's id) are matched by item number
            moved_el += db.execute(
                text(
                    "update ebay_listings el set product_id = m.pid, updated_at = now() "
                    "from unnest(cast(:p as bigint[]), cast(:d as text[])) as m(pid, dig) "
                    "where el.ebay_item_id = m.dig and el.product_id = :s"
                ),
                args,
            ).rowcount
            # ---- 4. sales and order lines, matched back by eBay item number ---------------
            moved_sales = db.execute(
                text(
                    "update sales_transactions t set product_id = m.pid "
                    "from unnest(cast(:p as bigint[]), cast(:d as text[])) as m(pid, dig) "
                    "where t.product_id = :s "
                    "and regexp_replace(coalesce(cast(t.ebay_item_id as text), ''), '[^0-9]', '', 'g') = m.dig"
                ),
                args,
            ).rowcount
            line_ids = [
                x.id
                for x in db.execute(
                    text(
                        "update ebay_order_lines t set product_id = m.pid "
                        "from unnest(cast(:p as bigint[]), cast(:d as text[])) as m(pid, dig) "
                        "where t.product_id = :s "
                        "and regexp_replace(coalesce(cast(t.ebay_item_id as text), ''), '[^0-9]', '', 'g') = m.dig "
                        "returning t.id"
                    ),
                    args,
                )
            ]
            moved_lines = len(line_ids)
            if line_ids:
                moved_holds = db.execute(
                    text(
                        "update stock_reservations sr set product_id = l.product_id "
                        "from ebay_order_lines l "
                        "where l.id = any(cast(:l as bigint[])) and sr.ebay_order_line_id = l.id and sr.product_id = :s"
                    ),
                    {"l": line_ids, "s": sid},
                ).rowcount

        # ---- 5. stock: typed by the person, recorded in the ledger like a merge does -----
        for pid in restore_ids:
            if qty[pid] != 0:
                db.execute(
                    text(
                        "insert into inventory_transactions "
                        "(product_id, transaction_type, quantity_change, reference, legacy_created_by) "
                        "values (:p, 'Adjustment', :d, :ref, :by)"
                    ),
                    {"p": pid, "d": qty[pid], "ref": f"Parts clean-up unmerge of merge #{log_id}", "by": user.email},
                )

        # ---- verify before committing -----------------------------------------------------
        have = db.execute(
            text("select count(*) from products where id = any(cast(:i as bigint[]))"), {"i": restore_ids}
        ).scalar()
        back = db.execute(
            text("select count(*) from channel_listings where product_id = any(cast(:i as bigint[]))"), {"i": restore_ids}
        ).scalar()
        if have != len(restore_ids) or back < moved_cl:
            db.rollback()
            raise HTTPException(500, "Safety check failed after restoring. Nothing was changed.")

        summary = {
            "products_restored": len(restore_ids),
            "fitment_rows_taken_off_kept_part": shared_fit,
            "ebay_links_returned": moved_cl,
            "listing_records_returned": moved_el,
            "sales_rows_returned": moved_sales,
            "order_lines_returned": moved_lines,
            "stock_holds_returned": moved_holds,
            "note": body.note,
        }
        db.execute(
            text(
                "insert into part_unmerge_log (merge_log_id, unmerged_by_email, restored_product_ids, summary) "
                "values (:m, :e, cast(:r as bigint[]), cast(:s as jsonb))"
            ),
            {"m": log_id, "e": user.email, "r": restore_ids, "s": json.dumps(summary)},
        )
        finish(db, refresh=True)
        return {"log_id": log_id, "survivor_id": sid, "restored_product_ids": restore_ids, **summary}
    except HTTPException:
        raise
    except Exception as exc:  # any surprise = full rollback
        db.rollback()
        first = (str(exc).strip().splitlines() or [""])[0][:220]
        raise HTTPException(500, f"Unmerge failed and was rolled back; nothing changed. ({type(exc).__name__}: {first})")


@router.get("/price-differences")
def price_differences(limit: int = Query(500, le=2000), db: Session = Depends(get_db)):
    """Read-only. Past merges whose products had DIFFERENT list prices when they were merged (the merge kept one
    price and threw the others away). Newest first. A merge that was already unmerged is flagged, not hidden."""
    _ensure_unmerge_table(db)
    rows = db.execute(
        text(
            """
            select l.id, l.created_at, l.merged_by_email, l.survivor_product_id, l.survivor_title, l.merged_count,
                   (u.merge_log_id is not null) as unmerged,
                   (select jsonb_agg(jsonb_build_object('price', e->>'list_price', 'label', e->>'custom_label_sku'))
                      from jsonb_array_elements(l.snapshot->'products') e) as prods
            from part_merge_log l
            left join part_unmerge_log u on u.merge_log_id = l.id
            where jsonb_typeof(l.snapshot->'products') = 'array'
              and (select count(distinct round(nullif(e->>'list_price', '')::numeric, 2))
                     from jsonb_array_elements(l.snapshot->'products') e) > 1
            order by l.id desc
            limit :limit
            """
        ),
        {"limit": limit},
    ).all()
    items = []
    for r in rows:
        prices: dict[str, int] = {}
        labels: set[str] = set()
        for p in _json_obj(r.prods) or []:
            k = _price_key(p.get("price")) or "No price"
            prices[k] = prices.get(k, 0) + 1
            if (p.get("label") or "").strip():
                labels.add(p["label"].strip())
        items.append(
            {
                "id": r.id,
                "created_at": r.created_at,
                "merged_by_email": r.merged_by_email,
                "survivor_product_id": r.survivor_product_id,
                "survivor_title": r.survivor_title,
                "merged_count": r.merged_count,
                "unmerged": r.unmerged,
                "labels": sorted(labels)[:5],
                "prices": [
                    {"price": k, "products": v}
                    for k, v in sorted(prices.items(), key=lambda kv: (kv[0] == "No price", kv[0]))
                ],
            }
        )
    return {"total": len(items), "items": items}


# --------------------------------------------------------------------------
# 6. fill a missing description, condition and item specifics from the live eBay listings
#    Reads eBay only (GetItem). Nothing is ever sent to eBay. Only blank descriptions are written.
# --------------------------------------------------------------------------
_BLANK_DESC = "nullif(btrim(coalesce(p.description, '')), '') is null"
_BLANK_COND = "nullif(btrim(coalesce(p.condition::text, '')), '') is null"
_NO_SPECS = "not exists (select 1 from product_item_specifics s where s.product_id = p.id)"
# Only a LIVE listing can be read from eBay, so only products with an active listing are counted here. A product whose
# listings have all ended can never be filled by this screen (eBay answers "deleted", error 17), and trying would only
# use up the daily eBay call allowance (error 518). Fill those by hand on the product page.
_ACTIVE_CL = "lower(coalesce(cl.status, '')) = 'active'"
# every product that has an active eBay listing and is missing its description, its condition or its item specifics
_MERGED_BLANK = (
    f"from products p where ({_BLANK_DESC} or {_BLANK_COND} or {_NO_SPECS}) "
    f"and exists (select 1 from channel_listings cl where cl.product_id = p.id and {_ACTIVE_CL})"
)


@router.get("/blank-descriptions")
def blank_descriptions(db: Session = Depends(get_db)):
    """Products with an eBay listing that are missing a description, a condition or item specifics."""
    total = db.execute(text(f"select count(*) {_MERGED_BLANK}")).scalar()
    return {"total": total}


class FillDescIn(BaseModel):
    after_id: int = 0
    limit: int = Field(5, ge=1, le=10)


def _specifics_columns_ok(db: Session) -> Optional[str]:
    """None when product_item_specifics can be filled with (product_id, name, value, sort_order); otherwise why not."""
    cols = db.execute(
        text(
            "select column_name from information_schema.columns where table_schema = 'public' "
            "and table_name = 'product_item_specifics' and is_nullable = 'NO' and column_default is null "
            "and is_identity <> 'YES' and is_generated = 'NEVER'"
        )
    ).all()
    extra = [c[0] for c in cols if c[0] not in {"product_id", "name", "value", "sort_order"}]
    return ("product_item_specifics has required columns this screen does not fill in: " + ", ".join(extra)) if extra else None


@router.post("/fill-descriptions")
def fill_descriptions(body: FillDescIn, db: Session = Depends(get_db), user: AuthUser = Depends(require_admin)):
    """One batch: the next few products (by id, after `after_id`) missing a description, a condition or item specifics.
    For each, the product's eBay listings are read (its own listing first, active ones first) and the first listing
    that has something to give fills in ONLY what is blank: description (cleaned), condition, item specifics (only when
    the product has none). Nothing is sent to eBay. The page calls this again with `next_after_id` until `done`."""
    from app.ebay_edit import _read_item
    from app.sanitize import clean_description

    specs_problem = _specifics_columns_ok(db)
    ids = [
        r[0]
        for r in db.execute(
            text(f"select p.id {_MERGED_BLANK} and p.id > :a order by p.id limit :n"),
            {"a": body.after_id, "n": body.limit},
        ).all()
    ]
    results = []
    for pid in ids:
        need = db.execute(
            text(f"select ({_BLANK_DESC}) as d, ({_BLANK_COND}) as c, ({_NO_SPECS}) as s from products p where p.id = :p"),
            {"p": pid},
        ).first()
        listings = db.execute(
            text(
                "select coalesce(nullif(btrim(cl.store), ''), :main) as store, "
                "       regexp_replace(cast(cl.external_id as text), '[^0-9]', '', 'g') as item "
                "from channel_listings cl join products p on p.id = cl.product_id "
                f"where cl.product_id = :p and {_ACTIVE_CL} "
                "order by (regexp_replace(cast(cl.external_id as text), '[^0-9]', '', 'g') "
                "          = regexp_replace(coalesce(p.ebay_item_id, ''), '[^0-9]', '', 'g')) desc, "
                "         (lower(coalesce(cl.status, '')) = 'active') desc, cl.id limit 6"
            ),
            {"p": pid, "main": MAIN_STORE},
        ).all()
        status, why = "none", "eBay had nothing to fill in"
        for lst in listings:
            if not lst.item:
                continue
            try:
                item = _read_item(db, lst.store, lst.item)
            except HTTPException as e:
                why = f"eBay item {lst.item}: {e.detail}"
                continue
            except Exception as e:  # never let one listing stop the batch
                db.rollback()
                why = f"eBay item {lst.item}: {type(e).__name__}"
                continue
            filled = []
            try:
                if need.d:
                    cleaned = clean_description(item.get("description"))
                    if cleaned and db.execute(
                        text(f"update products p set description = :d, updated_at = now() where p.id = :p and {_BLANK_DESC}"),
                        {"d": cleaned, "p": pid},
                    ).rowcount:
                        filled.append("description")
                if need.c:
                    # every part is sold as New, so a blank condition becomes New (eBay's wording is not used)
                    if db.execute(
                        text(f"update products p set condition = 'New', updated_at = now() where p.id = :p and {_BLANK_COND}"),
                        {"p": pid},
                    ).rowcount:
                        filled.append("condition")
                if need.s and not specs_problem:
                    rows = [
                        (str(sp.get("name") or "").strip()[:100], ", ".join(sp.get("values") or [])[:500])
                        for sp in (item.get("item_specifics") or [])
                    ]
                    rows = [(n, v) for n, v in rows if n and v]
                    if rows and db.execute(text(f"select {_NO_SPECS} from products p where p.id = :p"), {"p": pid}).scalar():
                        for i, (n, v) in enumerate(rows):
                            db.execute(
                                text("insert into product_item_specifics (product_id, name, value, sort_order) values (:p, :n, :v, :o)"),
                                {"p": pid, "n": n, "v": v, "o": i},
                            )
                        filled.append(f"{len(rows)} item specifics")
                db.commit()
            except Exception as e:
                db.rollback()
                status, why = "error", f"{type(e).__name__}: {str(e)[:150]}"
                break
            if filled:
                status, why = "filled", f"{', '.join(filled)} (from eBay item {lst.item})"
                break
            why = f"eBay item {lst.item} had nothing new to add"
        if specs_problem and need.s and status != "filled":
            why += f"; item specifics skipped: {specs_problem}"
        results.append({"id": pid, "status": status, "note": why})
    return {
        "results": results,
        "next_after_id": ids[-1] if ids else body.after_id,
        "done": len(ids) < body.limit,
    }


# --------------------------------------------------------------------------
# 5. "does a product like this already exist?"  (used by the Add product form)
#    Read-only. It only WARNS; it never blocks creating a product.
# --------------------------------------------------------------------------
_STOPWORDS = {"the", "and", "for", "with", "fits", "fit", "new", "from", "your", "you"}


def _title_tokens(title: str) -> list[str]:
    """The distinctive words of a title: no filler words, no model years."""
    out: list[str] = []
    for tok in re.findall(r"[a-z0-9][a-z0-9.\-]*", title.lower()):
        tok = tok.rstrip(".-")
        if len(tok) < 3 or tok in _STOPWORDS or re.fullmatch(r"(19|20)\d\d(-(19|20)?\d\d)?", tok):
            continue
        if tok not in out:
            out.append(tok)
    return sorted(out, key=len, reverse=True)[:8]


@router.get("/similar")
def similar(
    title: str = Query("", max_length=300),
    ebay_item_id: Optional[str] = Query(None, max_length=100),
    part_number: Optional[str] = Query(None, max_length=100),
    exclude_id: Optional[int] = None,
    db: Session = Depends(get_db),
):
    sku = clean_ebay_item_id(ebay_item_id)
    pn = (part_number or "").strip() or None
    tokens = _title_tokens(title)
    use_title = len(tokens) >= 2
    if not use_title and not sku and not pn:
        return {"matches": []}

    words = tokens if use_title else []
    params: dict = {f"t{i}": f"%{t}%" for i, t in enumerate(words)}
    params.update({"sku": sku, "pn": pn, "x": exclude_id})
    score = " + ".join(
        f"(case when p.title ilike cast(:t{i} as text) then 1 else 0 end)" for i in range(len(words))
    ) or "0"
    need = max(2, math.ceil(len(tokens) * 0.7)) if use_title else 1000
    params["need"] = need

    rows = db.execute(
        text(
            f"""
            select * from (
              select p.id, p.ebay_item_id, p.title, p.list_price, p.quantity_on_hand, p.is_published,
                     (select count(*) from channel_listings cl where cl.product_id = p.id) as listing_count,
                     (select coalesce(sum(l.merged_count), 0) from part_merge_log l
                       where l.survivor_product_id = p.id) as prior_merges,
                     ({score}) as score,
                     (cast(:sku as text) is not null and lower(p.ebay_item_id) = lower(cast(:sku as text))) as same_sku,
                     (cast(:pn as text) is not null and (
                        lower(p.manufacturer_part_number) = lower(cast(:pn as text))
                        or exists (select 1 from product_item_specifics s
                                    where s.product_id = p.id and s.name in ({_PN_NAMES})
                                      and lower(s.value) = lower(cast(:pn as text)))
                     )) as same_pn
              from products p
              where p.id <> coalesce(cast(:x as bigint), -1)
            ) m
            where m.same_sku or m.same_pn or m.score >= :need
            order by m.same_pn desc, m.same_sku desc, m.score desc, m.listing_count desc, m.id
            limit 8
            """
        ),
        params,
    ).all()

    matches = []
    for r in rows:
        d = dict(r._mapping)
        if d["same_pn"]:
            reason = "same part number"
        elif d["same_sku"]:
            reason = "same eBay item ID"
        else:
            reason = f"title shares {d['score']} of {len(tokens)} key words"
        matches.append(
            {
                "id": d["id"],
                "ebay_item_id": d["ebay_item_id"],
                "title": d["title"],
                "list_price": d["list_price"],
                "quantity_on_hand": d["quantity_on_hand"],
                "is_published": d["is_published"],
                "listing_count": d["listing_count"],
                "prior_merges": d["prior_merges"],
                "reason": reason,
            }
        )
    return {"matches": matches}


# --------------------------------------------------------------------------
# 4. history
# --------------------------------------------------------------------------
@router.get("/log")
def merge_log(
    limit: int = Query(50, le=500),
    survivor_id: Optional[int] = Query(None, description="only the merges folded into this kept product"),
    db: Session = Depends(get_db),
):
    _ensure_unmerge_table(db)
    rows = db.execute(
        text(
            "select l.id, l.created_at, l.merged_by_email, l.survivor_product_id, l.survivor_title, "
            "l.merged_count, l.qty_before, l.qty_after, l.note, u.created_at as unmerged_at "
            "from part_merge_log l left join part_unmerge_log u on u.merge_log_id = l.id "
            "where (cast(:sid as bigint) is null or l.survivor_product_id = cast(:sid as bigint)) "
            "order by l.id desc limit :limit"
        ),
        {"limit": limit, "sid": survivor_id},
    ).all()
    return [dict(r._mapping) for r in rows]


# --------------------------------------------------------------------------
# Catalog-ordered SKUs with reserved numbers (app/sku_reserve.py)
# --------------------------------------------------------------------------
# Automatic, then Rocky Mountain, then a block of 1000 each for Niche and Sinera, then everything else. Every product is renumbered.
# /sku-catalog/plan is read only. /sku-catalog/apply starts a background run (typed confirmation); /sku-catalog/status is polled.
from app import sku_reserve  # noqa: E402


@router.get("/sku-catalog/plan")
def sku_catalog_plan(
    scope: str = Query("all", pattern="^(all|active)$", description="'all' catalog rows or only 'active' ones"),
    number_from: Optional[int] = Query(None, ge=1, description="only renumber the products planned for numbers from this one"),
    number_to: Optional[int] = Query(None, ge=1, description="... up to this one"),
    db: Session = Depends(get_db),
):
    """Read only: what every catalog would get, how many numbers are reserved, how many products change."""
    if (number_from is None) != (number_to is None):
        raise HTTPException(400, "Give both ends of the number range, or neither.")
    try:
        out = sku_reserve.public_plan(sku_reserve.build_plan(db, scope, number_from, number_to), db)
    except ValueError as e:
        db.rollback()
        raise HTTPException(409, str(e))
    db.rollback()
    return out


class SkuCatalogApplyIn(BaseModel):
    scope: str = Field("all", pattern="^(all|active)$")
    confirm: str = Field(..., description="must be RENUMBER")
    number_from: Optional[int] = Field(None, ge=1)  # both or neither: only the products planned for these numbers
    number_to: Optional[int] = Field(None, ge=1)
    update_snapshots: bool = False  # also rewrite ebay_listings.sku (the copy saved at merge time)


@router.post("/sku-catalog/apply")
def sku_catalog_apply(body: SkuCatalogApplyIn, user: AuthUser = Depends(require_admin)):
    if body.confirm.strip().upper() != "RENUMBER":
        raise HTTPException(400, "Type RENUMBER to confirm.")
    if (body.number_from is None) != (body.number_to is None):
        raise HTTPException(400, "Give both ends of the number range, or neither.")
    return sku_reserve.start_apply(body.scope, body.update_snapshots, body.number_from, body.number_to)


@router.get("/sku-catalog/status")
def sku_catalog_status():
    return sku_reserve.get_state()
