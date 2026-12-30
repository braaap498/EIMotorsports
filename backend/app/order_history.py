"""Customer order history across sales channels (read only)."""
from datetime import date
from typing import Optional

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.auth import needs, require_route_access
from app.database import get_db
from app.dropship_auto import AMAZON_PREFIX, WEB_PREFIX

router = APIRouter(prefix="/order-history", tags=["order-history"], dependencies=[Depends(require_route_access)])

WEB = """select 'Website' as channel, o.order_number::text as ref, null::text as store,
  coalesce(o.paid_at, (to_jsonb(o)->>'created_at')::timestamptz) as at,
  case when o.status = 'cancelled' then 'cancelled' when o.shipped_at is not null then 'shipped'
       when o.status = 'paid' then 'open' else o.status::text end as state,
  o.total_cents / 100.0 as total, o.customer_name::text as buyer, o.customer_email::text as contact,
  o.shipping_address::jsonb as address, to_jsonb(o)->>'tracking_number' as tracking,
  (select jsonb_agg(jsonb_build_object('qty', i.quantity, 'title', i.title, 'sku', p.sku_display))
     from order_items i left join products p on p.id = i.product_id where i.order_id = o.id) as items,
  :web || o.order_number as job_key, false as drop_line, false as own_line
from orders o where o.status <> 'pending_payment'"""

EBAY = """select 'eBay', o.ebay_order_id::text, o.store::text, coalesce(o.paid_at, o.created_at_ebay),
  case when o.cancelled then 'cancelled' when o.shipped_at_ebay is not null then 'shipped' else 'open' end,
  o.total, o.ship_name::text, o.buyer_username::text,
  jsonb_build_object('line1', o.ship_street1, 'line2', o.ship_street2, 'city', o.ship_city, 'state', o.ship_state,
                     'zip', o.ship_zip, 'country', o.ship_country),
  o.tracking_number::text,
  (select jsonb_agg(jsonb_build_object('qty', l.quantity, 'title', l.title, 'sku', coalesce(p.sku, l.custom_label), 'item', l.ebay_item_id))
     from ebay_order_lines l left join products p on p.id = l.product_id where l.order_pk = o.id),
  o.ebay_order_id::text,
  exists (select 1 from ebay_order_lines l where l.order_pk = o.id and l.state = 'dropship'),
  exists (select 1 from ebay_order_lines l where l.order_pk = o.id and l.state in ('reserved', 'picked'))
from ebay_orders o"""

AMAZON = """select 'Amazon', o.amazon_order_id, o.account, coalesce(o.paid_at, o.created_at_amazon),
  case when o.cancelled then 'cancelled' when o.shipped_at is not null then 'shipped' else 'open' end,
  o.total, null::text, null::text,
  jsonb_build_object('state', o.buyer_state, 'zip', o.buyer_zip, 'country', o.buyer_country),
  o.tracking_number,
  (select jsonb_agg(jsonb_build_object('qty', l.quantity, 'title', l.title, 'sku', l.sku, 'item', l.asin))
     from amazon_order_lines l where l.order_pk = o.id),
  :amz || o.amazon_order_id,
  exists (select 1 from amazon_order_lines l where l.order_pk = o.id and l.state = 'dropship'),
  exists (select 1 from amazon_order_lines l where l.order_pk = o.id and l.state in ('reserved', 'picked'))
from amazon_orders o"""

_ORDER = ["name", "line1", "address1", "street", "line2", "address2", "city", "state", "zip", "postal_code", "country"]


def address_text(a: Optional[dict]) -> str:
    a = a or {}
    keys = sorted(a, key=lambda k: _ORDER.index(k) if k in _ORDER else len(_ORDER))
    return ", ".join(str(a[k]) for k in keys if a[k])


@router.get("")
@needs("inventory.ship")
def order_history(
    q: str = "",
    channel: str = "",
    state: str = "",
    fulfillment: str = "",
    start: Optional[date] = None,
    end: Optional[date] = None,
    page: int = Query(1, ge=1),
    db: Session = Depends(get_db),
):
    parts = [WEB, EBAY]
    if db.execute(text("select to_regclass('amazon_orders')")).scalar():  # only after the first Amazon sync
        parts.append(AMAZON)
    where, params = ["true"], {"off": (page - 1) * 50, "web": WEB_PREFIX, "amz": AMAZON_PREFIX}
    # drop shipped = a drop ship job that was not dismissed, or a line marked drop ship
    job = "false"
    if db.execute(text("select to_regclass('dropship_jobs')")).scalar():
        job = "exists (select 1 from dropship_jobs j where j.ebay_order_id = x.job_key and j.stage <> 'dismissed')"
    drop = f"(x.drop_line or {job})"
    how = f"case when {drop} and x.own_line then 'both' when {drop} then 'drop ship' else 'EI' end"
    if fulfillment in ("drop ship", "EI"):  # an order split between the two shows under both
        where.append("fulfillment in (:f, 'both')")
        params["f"] = fulfillment
    for name, value, clause in (("ch", channel, "channel = :ch"), ("st", state, "state = :st"),
                                ("a", start, "at >= :a"), ("b", end, "at < cast(:b as date) + 1")):
        if value:
            where.append(clause)
            params[name] = value
    # every word must appear somewhere on the order: buyer, address, numbers, items or tracking
    for n, word in enumerate(q.split()[:8]):
        where.append(f"concat_ws(' ', ref, buyer, contact, address::text, tracking, items::text) ilike :w{n}")
        params[f"w{n}"] = "%" + word.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
    rows = db.execute(
        text(f"select *, count(*) over() as total_rows from (select x.*, {how} as fulfillment from ({' union all '.join(parts)}) x) y "
             f"where {' and '.join(where)} order by at desc nulls last, ref limit 50 offset :off"),
        params,
    ).mappings().all()
    return {
        "total": rows[0]["total_rows"] if rows else 0,
        "items": [{**{k: v for k, v in r.items() if k not in ("total_rows", "job_key", "drop_line", "own_line")}, "address": address_text(r["address"])} for r in rows],
    }


# ---- one customer's marketplace orders, matched on name AND street AND ZIP ----

_SHORT = {"street": "st", "road": "rd", "avenue": "ave", "drive": "dr", "lane": "ln", "court": "ct", "boulevard": "blvd",
          "circle": "cir", "highway": "hwy", "place": "pl", "apartment": "apt", "north": "n", "south": "s", "east": "e", "west": "w"}


def _plain(s) -> str:
    words = "".join(c if c.isalnum() else " " for c in str(s or "").lower()).split()
    return " ".join(_SHORT.get(w, w) for w in words)


def customer_key(name, address: Optional[dict]) -> Optional[str]:
    a = address or {}
    parts = [_plain(name), _plain(f"{a.get('line1') or ''} {a.get('line2') or ''}"), str(a.get("zip") or "").strip()[:5].lower()]
    return "|".join(parts) if all(parts) else None


def _ensure_removed(db: Session) -> None:
    db.execute(text("create table if not exists order_history_removed (customer_key text not null, channel text not null, "
                    "ref text not null, removed_at timestamptz not null default now(), primary key (customer_key, channel, ref))"))
    db.execute(text("alter table order_history_removed enable row level security"))  # not readable through the public API
    db.commit()


# Amazon is not here: no buyer name or street is saved for it, so it cannot be matched.
_MARKET = f"select * from ({WEB} and false union all {EBAY}) x"


@router.get("/customer")
@needs("inventory.ship")
def customer_history(channel: str, ref: str, db: Session = Depends(get_db)):
    _ensure_removed(db)
    params = {"web": WEB_PREFIX, "ch": channel, "ref": ref}
    first = db.execute(text(f"{_MARKET} where channel = :ch and ref = :ref limit 1"), params).mappings().first()
    key = customer_key(first["buyer"], first["address"]) if first else None
    if not key:
        return {"key": None, "items": []}
    params["zip"] = key.rsplit("|", 1)[1]
    rows = db.execute(text(f"{_MARKET} where lower(left(address->>'zip', 5)) = :zip order by at desc nulls last"), params).mappings().all()
    removed = {(r.channel, r.ref) for r in db.execute(text("select channel, ref from order_history_removed where customer_key = :k"), {"k": key})}
    return {
        "key": key,
        "name": first["buyer"],
        "address": address_text(first["address"]),
        "items": [{"channel": r["channel"], "ref": r["ref"], "at": r["at"], "total": r["total"], "items": r["items"],
                   "removed": (r["channel"], r["ref"]) in removed}
                  for r in rows if customer_key(r["buyer"], r["address"]) == key],
    }


class RemovedIn(BaseModel):
    key: str
    channel: str
    ref: str
    removed: bool


@router.post("/customer/remove")
@needs("inventory.ship")
def set_removed(body: RemovedIn, db: Session = Depends(get_db)):
    _ensure_removed(db)
    sql = ("insert into order_history_removed (customer_key, channel, ref) values (:key, :channel, :ref) on conflict do nothing"
           if body.removed else "delete from order_history_removed where customer_key = :key and channel = :channel and ref = :ref")
    db.execute(text(sql), body.model_dump(exclude={"removed"}))
    db.commit()
    return {"ok": True}
