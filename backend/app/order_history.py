"""Customer order history across sales channels (read only)."""
from datetime import date
from typing import Optional

from fastapi import APIRouter, Depends, Query
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.auth import needs, require_route_access
from app.database import get_db

router = APIRouter(prefix="/order-history", tags=["order-history"], dependencies=[Depends(require_route_access)])

WEB = """select 'Website' as channel, o.order_number::text as ref, null::text as store,
  coalesce(o.paid_at, (to_jsonb(o)->>'created_at')::timestamptz) as at,
  case when o.status = 'cancelled' then 'cancelled' when o.shipped_at is not null then 'shipped'
       when o.status = 'paid' then 'open' else o.status::text end as state,
  o.total_cents / 100.0 as total, o.customer_name::text as buyer, o.customer_email::text as contact,
  o.shipping_address::jsonb as address, to_jsonb(o)->>'tracking_number' as tracking,
  (select jsonb_agg(jsonb_build_object('qty', i.quantity, 'title', i.title, 'sku', p.sku_display))
     from order_items i left join products p on p.id = i.product_id where i.order_id = o.id) as items
from orders o where o.status <> 'pending_payment'"""

EBAY = """select 'eBay', o.ebay_order_id::text, o.store::text, coalesce(o.paid_at, o.created_at_ebay),
  case when o.cancelled then 'cancelled' when o.shipped_at_ebay is not null then 'shipped' else 'open' end,
  o.total, o.ship_name::text, o.buyer_username::text,
  jsonb_build_object('line1', o.ship_street1, 'line2', o.ship_street2, 'city', o.ship_city, 'state', o.ship_state,
                     'zip', o.ship_zip, 'country', o.ship_country),
  o.tracking_number::text,
  (select jsonb_agg(jsonb_build_object('qty', l.quantity, 'title', l.title, 'sku', coalesce(p.sku, l.custom_label), 'item', l.ebay_item_id))
     from ebay_order_lines l left join products p on p.id = l.product_id where l.order_pk = o.id)
from ebay_orders o"""

AMAZON = """select 'Amazon', o.amazon_order_id, o.account, coalesce(o.paid_at, o.created_at_amazon),
  case when o.cancelled then 'cancelled' when o.shipped_at is not null then 'shipped' else 'open' end,
  o.total, null::text, null::text,
  jsonb_build_object('state', o.buyer_state, 'zip', o.buyer_zip, 'country', o.buyer_country),
  o.tracking_number,
  (select jsonb_agg(jsonb_build_object('qty', l.quantity, 'title', l.title, 'sku', l.sku, 'item', l.asin))
     from amazon_order_lines l where l.order_pk = o.id)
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
    start: Optional[date] = None,
    end: Optional[date] = None,
    page: int = Query(1, ge=1),
    db: Session = Depends(get_db),
):
    parts = [WEB, EBAY]
    if db.execute(text("select to_regclass('amazon_orders')")).scalar():  # only after the first Amazon sync
        parts.append(AMAZON)
    where, params = ["true"], {"off": (page - 1) * 50}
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
        text(f"select *, count(*) over() as total_rows from ({' union all '.join(parts)}) x "
             f"where {' and '.join(where)} order by at desc nulls last, ref limit 50 offset :off"),
        params,
    ).mappings().all()
    return {
        "total": rows[0]["total_rows"] if rows else 0,
        "items": [{**{k: v for k, v in r.items() if k != "total_rows"}, "address": address_text(r["address"])} for r in rows],
    }
