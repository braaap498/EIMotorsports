"""
eBay sales capture: every sale on every connected store becomes a record here, linked to the
listing (item id) and the product, and sets the parts aside so "available" drops at once.

Mounted at /admin/ebay-sales/* (owner/admin only), plus ONE public route for an optional outside
"pinger" (see run_due_public) that wakes a sleeping free-tier server.

HOW A SALE FLOWS
  1. A check (poll) asks eBay's Trading API GetOrders for orders CHANGED since the last check
     (with 15 minutes of overlap, so a late change is never missed). Nothing is lost if the server
     was asleep: the next check simply starts from where the last good one ended.
  2. Each order is saved (ebay_orders) with one line per item (ebay_order_lines). The line keeps the
     eBay item id, so sales can be reported per listing as well as per product.
  3. A PAID line that is linked to a product SETS PARTS ASIDE (stock_reservations, the same table
     website orders use), writes a sales_transactions row, and queues a quantity update for every
     other eBay listing of that product, so none of them can be bought past what is left.
     quantity_on_hand does NOT change here. It changes when the part is scanned out on the Ship
     screen with the eBay order number as the reference (see take_stock_for_reference).
  4. A cancelled order that has not been picked releases its parts and removes its sales row.
  4b. Every paid order is also copied into the analytics tables (feed_analytics), so the eBay Analytics tab
     needs no report uploads for new sales. A report you upload later replaces those rows for its dates.
  5. A line whose item is not linked to a product yet is kept as 'unmatched' and re-checked on
     every poll, so it starts counting as soon as the listing is linked.

REFUNDS: eBay's refund amounts (order MonetaryDetails) are saved on the order. A FULLY refunded order is not a
sale: it is treated like a cancelled one (parts released if not yet picked, sales row removed). A partial refund
keeps the sale and records the refunded amount on its sales row (sales_transactions.refund_amount) so reports can
subtract it. Parts already picked are NOT put back on the shelf automatically; whether the part comes back is a
person's decision (adjust the count on the Inventory screen if it does).

THE FIRST CHECK (and "import history") never sets parts aside for orders eBay already shows as
shipped; those are recorded as 'history' so old, finished sales don't lock up stock.

Quantity updates on eBay only run when BOTH "Live pushes" and "Update quantities after a sale" are
ON for the store, and only touch active fixed-price listings without variations.
"""
import hmac
import re
from xml.sax.saxutils import escape
import logging
import os
import threading
import time
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from typing import Literal, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import bindparam, text
from sqlalchemy.orm import Session

from app.auth import AuthUser, current_user, needs, require_admin, require_route_access
from app import order_activity
from app.database import _session_factory, get_db
from app.ebay_listing_photos import listing_thumbs, pick_thumb
from app.images import thumb_url
from app.ebay_edit import NS, _ensure_zero_table, _failed, _first_message, _read_item, _trading
from app.stock import alt_share, available_sql, lock_products, same_part_sql, take_alternative_units, take_kit_components

log = logging.getLogger(__name__)

router = APIRouter(prefix="/ebay-sales", tags=["admin-ebay-sales"], dependencies=[Depends(require_admin)])
public_router = APIRouter(tags=["ebay-sales-public"])
# The same order actions for warehouse staff: the Inventory > Pick & ship > eBay orders screen (inventory.ship).
ship_router = APIRouter(prefix="/inventory/ebay-orders", tags=["inventory-ebay-orders"], dependencies=[Depends(require_route_access)])

OVERLAP = timedelta(minutes=15)
FIRST_LOOKBACK_DAYS = 3
MAX_WINDOW_DAYS = 89           # eBay will not look further back than 90 days
MAX_CALL_DAYS = 29             # eBay's GetOrders refuses a ModTime window over 30 days; longer look-backs are split
SHIPPED_HISTORY_DAYS = 7       # an order shipped longer ago than this is never set aside by a normal check
QTY_PER_RUN = 20               # listings updated on eBay per check (each one is two eBay calls)
QTY_MAX_ATTEMPTS = 5
DIGITS = "regexp_replace(cast(external_id as text), '[^0-9]', '', 'g')"


# --------------------------------------------------------------------------
# small helpers
# --------------------------------------------------------------------------
def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(d: datetime) -> str:
    return d.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _dt(s: Optional[str]) -> Optional[datetime]:
    if not s:
        return None
    try:
        d = datetime.fromisoformat(s.strip().replace("Z", "+00:00"))
        return d if d.tzinfo else d.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def _num(s: Optional[str]) -> Optional[Decimal]:
    try:
        return Decimal((s or "").strip()) if (s or "").strip() else None
    except InvalidOperation:
        return None


def _t(el: ET.Element, path: str) -> str:
    return (el.findtext("/".join(NS + p for p in path.split("/"))) or "").strip()


# --------------------------------------------------------------------------
# tracking columns on ebay_orders (added on first use, like the zero-quantity table)
# --------------------------------------------------------------------------
_tracking_ready = False


def _ensure_tracking_cols(db: Session) -> None:
    """Tracking number and carrier for each order. Must run BEFORE the request touches ebay_orders (adding a column
    needs a lock that a request already holding the table would block on)."""
    global _tracking_ready
    if _tracking_ready:
        return
    db.execute(text("alter table ebay_orders add column if not exists tracking_number text"))
    db.execute(text("alter table ebay_orders add column if not exists tracking_carrier text"))
    db.execute(text("alter table ebay_orders add column if not exists tracking_checked_at timestamptz"))
    # Ship-to address for the label (separate from buyer_state / buyer_zip / buyer_country, which feed sales analytics)
    for col in ("ship_name", "ship_street1", "ship_street2", "ship_city", "ship_state", "ship_zip", "ship_country"):
        db.execute(text(f"alter table ebay_orders add column if not exists {col} text"))
    db.execute(text("alter table ebay_orders add column if not exists ship_via_hub boolean"))
    db.commit()
    _tracking_ready = True


def _tracking_of(o: ET.Element) -> tuple[Optional[str], Optional[str]]:
    """First tracking number + carrier eBay shows anywhere on this order (it sits on the transactions)."""
    for t in o.iter(f"{NS}ShipmentTrackingDetails"):
        num = (t.findtext(f"{NS}ShipmentTrackingNumber") or "").strip()
        if num:
            return num[:60], ((t.findtext(f"{NS}ShippingCarrierUsed") or "").strip()[:40] or None)
    return None, None


# --------------------------------------------------------------------------
# reading orders from eBay
# --------------------------------------------------------------------------
def _parse_orders(root: ET.Element) -> list[dict]:
    out = []
    for o in root.findall(f"{NS}OrderArray/{NS}Order"):
        order_id = _t(o, "OrderID")
        if not order_id:
            continue
        lines = []
        tax = Decimal(0)
        for tr in o.findall(f"{NS}TransactionArray/{NS}Transaction"):
            tax += _num(_t(tr, "Taxes/TotalTaxAmount")) or Decimal(0)
            item_id = _t(tr, "Item/ItemID")
            if not item_id:
                continue
            txn = _t(tr, "TransactionID")
            lines.append(
                {
                    "line_key": _t(tr, "OrderLineItemID") or f"{item_id}-{txn or '0'}",
                    "item_id": item_id,
                    "txn": txn or None,
                    "title": _t(tr, "Item/Title") or None,
                    "label": _t(tr, "Item/SKU") or None,
                    "qty": int(_t(tr, "QuantityPurchased") or 1),
                    "price": _num(_t(tr, "TransactionPrice")),
                    "fee": _num(_t(tr, "FinalValueFee")),
                }
            )
        refund, refunded_at = Decimal(0), None
        for rf in o.findall(f"{NS}MonetaryDetails/{NS}Refunds/{NS}Refund"):
            if _t(rf, "RefundStatus").lower() == "failed":
                continue
            refund += _num(_t(rf, "RefundAmount")) or Decimal(0)
            when = _dt(_t(rf, "RefundTime"))
            if when and (refunded_at is None or when > refunded_at):
                refunded_at = when
        trk_no, trk_carrier = _tracking_of(o)
        # Where the parcel goes. Global Shipping Program / international orders are sent to eBay's shipping partner
        # first: for those the label address is the partner's, so that is what is saved (and flagged).
        hub = (_t(o, "IsMultiLegShipping").lower() == "true") and bool(
            _t(o, "MultiLegShippingDetails/SellerShipmentToLogisticsProvider/ShipToAddress/Street1")
        )
        ap = "MultiLegShippingDetails/SellerShipmentToLogisticsProvider/ShipToAddress" if hub else "ShippingAddress"
        out.append(
            {
                "ship_name": _t(o, f"{ap}/Name")[:120] or None,
                "street1": _t(o, f"{ap}/Street1")[:160] or None,
                "street2": _t(o, f"{ap}/Street2")[:160] or None,
                "city": _t(o, f"{ap}/CityName")[:80] or None,
                "ship_state": _t(o, f"{ap}/StateOrProvince")[:40] or None,
                "ship_zip": _t(o, f"{ap}/PostalCode")[:20] or None,
                "ship_country": _t(o, f"{ap}/Country")[:60] or None,
                "via_hub": hub,
                "tracking_number": trk_no,
                "tracking_carrier": trk_carrier,
                "refund": refund,
                "refunded_at": refunded_at,
                "tax": tax,
                "buyer": _t(o, "BuyerUserID")[:80] or None,
                "country": _t(o, "ShippingAddress/Country")[:60] or None,
                "ship_service": _t(o, "ShippingServiceSelected/ShippingService")[:80] or None,
                "id": order_id,
                "status": _t(o, "OrderStatus"),
                "created": _dt(_t(o, "CreatedTime")),
                "paid": _dt(_t(o, "PaidTime")),
                "shipped": _dt(_t(o, "ShippedTime")),
                "modified": _dt(_t(o, "CheckoutStatus/LastModifiedTime")),
                "state": _t(o, "ShippingAddress/StateOrProvince") or None,
                "zip": _t(o, "ShippingAddress/PostalCode") or None,
                "ship_charged": _num(_t(o, "ShippingServiceSelected/ShippingServiceCost")),
                "total": _num(_t(o, "Total")),
                "lines": lines,
            }
        )
    return out


def _fetch_orders(db: Session, store: str, since: datetime, until: datetime):
    """All orders changed between `since` and `until`. eBay's GetOrders refuses a time window longer than 30 days
    (error 406), so a longer look-back (the 90-day import, or a check after the server slept a long time) is asked
    for in pieces of at most MAX_CALL_DAYS days."""
    start = since
    while start < until:
        end = min(start + timedelta(days=MAX_CALL_DAYS), until)
        yield from _fetch_orders_window(db, store, start, end)
        start = end


def _fetch_orders_window(db: Session, store: str, since: datetime, until: datetime):
    page = 1
    while True:
        inner = (
            f"<ModTimeFrom>{_iso(since)}</ModTimeFrom><ModTimeTo>{_iso(until)}</ModTimeTo>"
            "<DetailLevel>ReturnAll</DetailLevel><OrderRole>Seller</OrderRole><OrderStatus>All</OrderStatus>"
            f"<Pagination><EntriesPerPage>100</EntriesPerPage><PageNumber>{page}</PageNumber></Pagination>"
        )
        root = _trading(db, store, "GetOrders", inner)
        if _failed(root):
            raise HTTPException(502, _first_message(root))
        yield from _parse_orders(root)
        if (root.findtext(f"{NS}HasMoreOrders") or "").lower() != "true" or page >= 60:
            return
        page += 1


# --------------------------------------------------------------------------
# matching a listing to a product, and the channel id eBay sales are filed under
# --------------------------------------------------------------------------
def _match_product(db: Session, item_id: str) -> Optional[int]:
    r = db.execute(
        text("select product_id from ebay_listings where ebay_item_id = :i and product_id is not null limit 1"),
        {"i": item_id},
    ).first()
    if r:
        return r.product_id
    r = db.execute(
        text(f"select product_id from channel_listings where {DIGITS} = :i and product_id is not null limit 1"),
        {"i": item_id},
    ).first()
    if r:
        return r.product_id
    r = db.execute(
        text(
            "select id from products where regexp_replace(coalesce(ebay_item_id, ''), '[^0-9]', '', 'g') = :i limit 1"
        ),
        {"i": item_id},
    ).first()
    if r:
        return r.id
    # last resort: an item number replaced by a relist still belongs to the same product
    try:
        with db.begin_nested():
            a = db.execute(
                text("select product_id from ebay_item_aliases where old_item_id = :i and product_id is not null limit 1"),
                {"i": item_id},
            ).first()
        return a.product_id if a else None
    except Exception:  # the table comes from ebay_item_aliases.sql; until it exists, matching works as before
        return None


def _channel_id(db: Session) -> Optional[int]:
    return db.execute(
        text("select channel_id from channel_listings group by channel_id order by count(*) desc limit 1")
    ).scalar()


# --------------------------------------------------------------------------
# what one order line does to stock and the sales record
# --------------------------------------------------------------------------
def _release_line(db: Session, line_id: int, sales_id: Optional[int]) -> None:
    db.execute(text("delete from stock_reservations where ebay_order_line_id = :l"), {"l": line_id})
    if sales_id:
        db.execute(text("delete from sales_transactions where id = :s"), {"s": sales_id})


_dropship_state_ready = False


def _ensure_dropship_state(db: Session) -> None:
    """ebay_order_lines.state can carry a CHECK listing the allowed words. If there is one that lacks 'dropship', add the word.
    Runs once per start; a problem is logged and the caller's own try/except decides what happens next."""
    global _dropship_state_ready
    if _dropship_state_ready:
        return
    try:
        rows = db.execute(
            text("select conname, pg_get_constraintdef(oid) as d from pg_constraint where conrelid = 'ebay_order_lines'::regclass and contype = 'c'")
        ).all()
        for r in rows:
            d = r.d or ""
            if "state" in d and "'reserved'" in d and "'dropship'" not in d:
                new = d.replace("'reserved'::text", "'reserved'::text, 'dropship'::text", 1)
                if new != d:
                    db.execute(text(f'alter table ebay_order_lines drop constraint "{r.conname}"'))
                    db.execute(text(f'alter table ebay_order_lines add constraint "{r.conname}" {new}'))
        db.commit()
        _dropship_state_ready = True
    except Exception:
        db.rollback()
        log.exception("could not make room for the 'dropship' line state")


def mark_lines_dropship(db: Session, ebay_order_id: str, product_ids) -> int:
    """A drop ship PO was made for these products of this eBay order: the distributor fills them, not our shelf. Their lines go
    from 'reserved' (Set aside) to 'dropship', the shelf hold is dropped, and the shelf count is NOT changed. The listing quantity is
    recalculated (the hold no longer counts). Returns how many lines moved."""
    pids = sorted({int(p) for p in (product_ids or []) if p is not None})
    if not pids or not ebay_order_id:
        return 0
    _ensure_dropship_state(db)
    rows = db.execute(
        text(
            "select id, product_id from ebay_order_lines where ebay_order_id = :o and state = 'reserved' "
            "and product_id = any(cast(:p as bigint[])) for update"
        ),
        {"o": ebay_order_id, "p": pids},
    ).all()
    for r in rows:
        db.execute(text("delete from stock_reservations where ebay_order_line_id = :l"), {"l": r.id})
        db.execute(text("update ebay_order_lines set state = 'dropship' where id = :l"), {"l": r.id})
    for pid in {r.product_id for r in rows if r.product_id}:
        enqueue_product(db, pid)
    db.commit()
    return len(rows)


def undo_lines_dropship(db: Session, ebay_order_id: str, product_ids) -> int:
    """The drop ship PO was cancelled: put its lines back to Set aside (the shelf hold returns) so the order is picked normally.
    An order that is cancelled or already shipped on eBay is left alone."""
    pids = sorted({int(p) for p in (product_ids or []) if p is not None})
    if not pids or not ebay_order_id:
        return 0
    rows = db.execute(
        text(
            "select l.id, l.product_id, l.quantity * coalesce(l.pieces_per_sale, 1) as quantity from ebay_order_lines l join ebay_orders o on o.id = l.order_pk "
            "where l.ebay_order_id = :o and l.state = 'dropship' and l.product_id = any(cast(:p as bigint[])) "
            "and not o.cancelled and o.shipped_at_ebay is null for update of l"
        ),
        {"o": ebay_order_id, "p": pids},
    ).all()
    for r in rows:
        lock_products(db, [r.product_id])
        db.execute(
            text(
                "insert into stock_reservations (order_id, product_id, quantity, status, expires_at, ebay_order_line_id) "
                "values (null, :p, :q, 'reserved', null, :l) on conflict (ebay_order_line_id) where ebay_order_line_id is not null do nothing"
            ),
            {"p": r.product_id, "q": r.quantity, "l": r.id},
        )
        db.execute(text("update ebay_order_lines set state = 'reserved' where id = :l"), {"l": r.id})
    for pid in {r.product_id for r in rows if r.product_id}:
        enqueue_product(db, pid)
    db.commit()
    return len(rows)


def _apply_line(db: Session, ln, od: dict, channel_id: Optional[int], skip_shipped: bool, first_in_order: bool) -> tuple[Optional[int], dict]:
    """Moves one order line to the state it should be in. Returns (product id whose stock changed or None, counts)."""
    c = {"reserved": 0, "cancelled": 0, "unmatched": 0}
    if ln.state in ("picked", "history", "cancelled", "reserved", "dropship") and not od["cancelled"]:
        return None, c        # nothing to do: already finished, already set aside, or being drop shipped (do not count it again)
    if od["cancelled"]:
        if ln.state in ("pending", "reserved", "unmatched", "dropship"):
            _release_line(db, ln.id, ln.sales_transaction_id)
            db.execute(
                text(
                    "update ebay_order_lines set state = 'cancelled', cancelled_at = now(), "
                    "sales_transaction_id = null where id = :l"
                ),
                {"l": ln.id},
            )
            c["cancelled"] = 1
            return ln.product_id, c
        return None, c
    if not od["paid"]:
        return None, c

    pid = ln.product_id or _match_product(db, ln.ebay_item_id)
    if pid is None:
        if ln.state != "unmatched":
            db.execute(text("update ebay_order_lines set state = 'unmatched' where id = :l"), {"l": ln.id})
        c["unmatched"] = 1
        return None, c

    # An order eBay shows as shipped is history (nothing to set aside) when this is a history import, OR when it shipped
    # long ago: a buyer leaving feedback, a refund, or a late tracking update makes eBay report an old order as
    # "changed", and a normal check would otherwise set its parts aside again.
    # PIECES PER SALE: one sale of this listing uses `pieces` units of the product (a 3-pack = 3). It is read from the listing the
    # first time the line is handled and then frozen on the line, so editing the listing later never changes an old order.
    from app.availability import listing_pieces, pieces_of

    pieces = pieces_of(ln.pieces_per_sale) if ln.pieces_per_sale else listing_pieces(db, ln.store, ln.ebay_item_id)
    units = int(ln.quantity or 0) * pieces      # units of the product this line takes off the shelf
    shipped_long_ago = bool(od["shipped"]) and od["shipped"] < _now() - timedelta(days=SHIPPED_HISTORY_DAYS)
    shipped_already = bool(od["shipped"]) and (skip_shipped or shipped_long_ago)
    sales_id = ln.sales_transaction_id
    if sales_id is None and channel_id is not None:
        sales_id = db.execute(
            text(
                """
                insert into sales_transactions
                  (product_id, channel_id, quantity_sold, unit_sale_price, unit_cost_at_sale, shipping_charged,
                   platform_fees, sale_date, order_reference, ship_to_state, ship_to_zip, ebay_item_id)
                values (:p, :ch, :q, :price,
                        (select nullif(to_jsonb(p)->>'cost', '')::numeric * :pc from products p where p.id = :p),
                        :ship, :fee, :d, :ref, :st, :zip, :item)
                returning id
                """
            ),
            {
                "p": pid, "ch": channel_id, "q": ln.quantity, "price": ln.unit_price, "pc": pieces,
                "ship": (od["ship_charged"] or 0) if first_in_order else 0, "fee": ln.fees,
                "d": ln.sale_date or od["paid"], "ref": ln.ebay_order_id, "st": od["state"], "zip": od["zip"],
                "item": ln.ebay_item_id,
            },
        ).scalar()
    if shipped_already:
        db.execute(
            text(
                "update ebay_order_lines set state = 'history', product_id = :p, sales_transaction_id = :s, "
                "pieces_per_sale = coalesce(pieces_per_sale, :pc) where id = :l"
            ),
            {"p": pid, "s": sales_id, "l": ln.id, "pc": pieces},
        )
        return None, c

    lock_products(db, [pid])
    db.execute(
        text(
            "insert into stock_reservations (order_id, product_id, quantity, status, expires_at, ebay_order_line_id) "
            "values (null, :p, :q, 'reserved', null, :l) on conflict (ebay_order_line_id) "
            "where ebay_order_line_id is not null do nothing"
        ),
        {"p": pid, "q": units, "l": ln.id},
    )
    db.execute(
        text(
            "update ebay_order_lines set state = 'reserved', product_id = :p, sales_transaction_id = :s, "
            "pieces_per_sale = coalesce(pieces_per_sale, :pc), reserved_at = coalesce(reserved_at, now()) where id = :l"
        ),
        {"p": pid, "s": sales_id, "l": ln.id, "pc": pieces},
    )
    c["reserved"] = 1
    return pid, c


_LINE_SQL = (
    "select id, state, product_id, quantity, unit_price, fees, ebay_item_id, ebay_order_id, "
    "sales_transaction_id, sale_date, store, pieces_per_sale from ebay_order_lines "
)


def _save_order(db: Session, store: str, o: dict, channel_id: Optional[int], skip_shipped: bool) -> tuple[set, dict]:
    counts = {"orders": 1, "new_lines": 0, "reserved": 0, "cancelled": 0, "unmatched": 0, "refunded": 0, "pk": 0}
    cancelled = o["status"] in ("Cancelled", "Inactive")
    paid = bool(o["paid"]) or o["status"] in ("Completed", "Shipped", "InProcess")
    row = db.execute(
        text(
            """
            insert into ebay_orders (store, ebay_order_id, ebay_status, paid_at, created_at_ebay, modified_at_ebay,
                                     shipped_at_ebay, buyer_state, buyer_zip, shipping_charged, total, cancelled,
                                     refund_total, refunded_at, buyer_username, buyer_country, shipping_service, tax_total,
                                     tracking_number, tracking_carrier,
                                     ship_name, ship_street1, ship_street2, ship_city, ship_state, ship_zip, ship_country,
                                     ship_via_hub)
            values (:s, :o, :st, :paid, :cr, :mod, :sh, :bs, :bz, :sc, :tot, :can, :rf, :rfat, :bu, :bc, :sv, :tx,
                    :tn, :tc, :sn, :s1, :s2, :ci, :sst, :szip, :sco, :hub)
            on conflict (store, ebay_order_id) do update set
              ebay_status = excluded.ebay_status,
              paid_at = coalesce(excluded.paid_at, ebay_orders.paid_at),
              modified_at_ebay = excluded.modified_at_ebay,
              shipped_at_ebay = coalesce(excluded.shipped_at_ebay, ebay_orders.shipped_at_ebay),
              buyer_state = coalesce(excluded.buyer_state, ebay_orders.buyer_state),
              buyer_zip = coalesce(excluded.buyer_zip, ebay_orders.buyer_zip),
              shipping_charged = coalesce(excluded.shipping_charged, ebay_orders.shipping_charged),
              total = coalesce(excluded.total, ebay_orders.total),
              cancelled = excluded.cancelled,
              refund_total = greatest(ebay_orders.refund_total, excluded.refund_total),
              refunded_at = coalesce(excluded.refunded_at, ebay_orders.refunded_at),
              buyer_username = coalesce(excluded.buyer_username, ebay_orders.buyer_username),
              buyer_country = coalesce(excluded.buyer_country, ebay_orders.buyer_country),
              shipping_service = coalesce(excluded.shipping_service, ebay_orders.shipping_service),
              tax_total = case when excluded.tax_total > 0 then excluded.tax_total else ebay_orders.tax_total end,
              tracking_number = coalesce(excluded.tracking_number, ebay_orders.tracking_number),
              tracking_carrier = coalesce(excluded.tracking_carrier, ebay_orders.tracking_carrier),
              ship_name = coalesce(excluded.ship_name, ebay_orders.ship_name),
              ship_street1 = coalesce(excluded.ship_street1, ebay_orders.ship_street1),
              ship_street2 = coalesce(excluded.ship_street2, ebay_orders.ship_street2),
              ship_city = coalesce(excluded.ship_city, ebay_orders.ship_city),
              ship_state = coalesce(excluded.ship_state, ebay_orders.ship_state),
              ship_zip = coalesce(excluded.ship_zip, ebay_orders.ship_zip),
              ship_country = coalesce(excluded.ship_country, ebay_orders.ship_country),
              ship_via_hub = coalesce(excluded.ship_via_hub, ebay_orders.ship_via_hub),
              updated_at = now()
            returning id
            """
        ),
        {
            "s": store, "o": o["id"], "st": o["status"], "paid": o["paid"], "cr": o["created"], "mod": o["modified"],
            "sh": o["shipped"], "bs": o["state"], "bz": o["zip"], "sc": o["ship_charged"], "tot": o["total"],
            "can": cancelled, "rf": o["refund"], "rfat": o["refunded_at"],
            "bu": o["buyer"], "bc": o["country"], "sv": o["ship_service"], "tx": o["tax"],
            "tn": o.get("tracking_number"), "tc": o.get("tracking_carrier"),
            "sn": o.get("ship_name"), "s1": o.get("street1"), "s2": o.get("street2"), "ci": o.get("city"),
            "sst": o.get("ship_state"), "szip": o.get("ship_zip"), "sco": o.get("ship_country"), "hub": o.get("via_hub"),
        },
    ).first()
    order_pk = row.id
    counts["pk"] = order_pk
    # A FULLY refunded order is not a sale: treated like a cancelled one (parts released if not yet picked,
    # sales row removed). A partial refund keeps the sale and records the refunded amount against it.
    fully_refunded = o["refund"] > 0 and (o["total"] or 0) > 0 and o["refund"] >= (o["total"] - Decimal("0.01"))
    od = {
        "paid": paid, "cancelled": cancelled or fully_refunded, "shipped": o["shipped"], "state": o["state"], "zip": o["zip"],
        "ship_charged": o["ship_charged"],
    }
    changed: set = set()
    for idx, l in enumerate(o["lines"]):
        ex = db.execute(text(_LINE_SQL + "where order_pk = :o and line_key = :k"), {"o": order_pk, "k": l["line_key"]}).first()
        if ex is None:
            lid = db.execute(
                text(
                    """
                    insert into ebay_order_lines (order_pk, store, ebay_order_id, line_key, ebay_item_id, ebay_transaction_id,
                                                  title, custom_label, quantity, unit_price, fees, sale_date, state)
                    values (:op, :s, :o, :k, :i, :t, :ti, :cl, :q, :pr, :fe, :d, 'pending')
                    returning id
                    """
                ),
                {
                    "op": order_pk, "s": store, "o": o["id"], "k": l["line_key"], "i": l["item_id"], "t": l["txn"],
                    "ti": l["title"], "cl": l["label"], "q": l["qty"], "pr": l["price"], "fe": l["fee"],
                    "d": o["paid"] or o["created"],
                },
            ).scalar()
            counts["new_lines"] += 1
            ex = db.execute(text(_LINE_SQL + "where id = :l"), {"l": lid}).first()
        pid, c = _apply_line(db, ex, od, channel_id, skip_shipped, idx == 0)
        if pid:
            changed.add(pid)
        for k in ("reserved", "cancelled", "unmatched"):
            counts[k] += c[k]
    if o["refund"] > 0:
        counts["refunded"] = 1
        sales = db.execute(
            text(
                "select sales_transaction_id as sid, coalesce(unit_price, 0) * quantity as v from ebay_order_lines "
                "where order_pk = :o and sales_transaction_id is not null"
            ),
            {"o": order_pk},
        ).all()
        total_v = sum(float(r.v) for r in sales)
        for r in sales:
            share = o["refund"] * (Decimal(str(r.v)) / Decimal(str(total_v))) if total_v > 0 else o["refund"] / len(sales)
            db.execute(
                text("update sales_transactions set refund_amount = :a where id = :s"),
                {"a": share.quantize(Decimal("0.01")), "s": r.sid},
            )
    return changed, counts


def _rematch(db: Session, store: str, channel_id: Optional[int]) -> tuple[set, dict]:
    """Lines saved before their listing was linked to a product: try again."""
    counts = {"reserved": 0, "cancelled": 0, "unmatched": 0}
    changed: set = set()
    rows = db.execute(
        text(
            "select l.id, l.state, l.product_id, l.quantity, l.unit_price, l.fees, l.ebay_item_id, l.ebay_order_id, "
            "l.sales_transaction_id, l.sale_date, l.store, l.pieces_per_sale, o.paid_at, o.cancelled, o.shipped_at_ebay, o.buyer_state, "
            "o.buyer_zip, o.shipping_charged from ebay_order_lines l join ebay_orders o on o.id = l.order_pk "
            "where l.store = :s and l.state = 'unmatched' limit 500"
        ),
        {"s": store},
    ).all()
    for r in rows:
        od = {
            "paid": bool(r.paid_at), "cancelled": r.cancelled, "shipped": r.shipped_at_ebay, "state": r.buyer_state,
            "zip": r.buyer_zip, "ship_charged": r.shipping_charged,
        }
        pid, c = _apply_line(db, r, od, channel_id, True, True)
        db.commit()
        if pid:
            changed.add(pid)
        counts["reserved"] += c["reserved"]
    return changed, counts


# --------------------------------------------------------------------------
# keeping eBay's quantities in step (every listing of a product)
# --------------------------------------------------------------------------
def _available(db: Session, product_id: int, listing_dropship: bool = False) -> int:
    """What can be sold from this product: our own count, plus the distributor's where the availability rule allows
    (app/availability.py; the same as the own count while its switch is OFF)."""
    from app.availability import effective

    return effective(db, product_id, listing_dropship)


def _sharing_parts(db: Session, product_id: int) -> list[int]:
    """The product plus, when a kit or a kit's part changed hands, everything whose quantity moves with it: the single-part
    products that are its parts, and every kit that uses them."""
    try:
        with db.begin_nested():
            ids = db.execute(
                text(
                    "with mine as (select * from product_kit_parts where product_id = :p), "
                    "used as (select distinct k2.product_id as id, k2.id as line from mine k join product_kit_parts k2 on "
                    + same_part_sql("k", "k2") + ") select id from used"
                ),
                {"p": product_id},
            ).scalars().all()
        return sorted({int(product_id), *map(int, ids)})
    except Exception:
        log.exception("could not find the products sharing parts with %s", product_id)
        return [int(product_id)]


def enqueue_product(db: Session, product_id: int) -> int:
    """Queue quantity updates for this product and every product whose quantity moves with it (kits and their parts)."""
    count = 0
    for pid in _sharing_parts(db, product_id):
        n = _enqueue_one(db, pid)
        if pid == int(product_id):
            count = n
    return count


def _enqueue_one(db: Session, product_id: int) -> int:
    """Queue a quantity update for each eBay listing of this product, on stores that allow it."""
    rows = db.execute(
        text(
            f"select cl.store, {DIGITS.replace('external_id', 'cl.external_id')} as item, coalesce(cl.dropship_ok, false) as dropship_ok, "
            "coalesce(cl.pieces_per_sale, 1) as pieces "
            "from channel_listings cl join ebay_accounts a on a.store = cl.store "
            "where cl.product_id = :p and cl.external_id is not null "
            "and a.sales_qty_push_enabled and a.live_pushes_enabled and a.refresh_token_enc is not null"
        ),
        {"p": product_id},
    ).all()
    for r in rows:
        if not r.item:
            continue
        from app.availability import packs

        avail = packs(_available(db, product_id, bool(r.dropship_ok)), r.pieces)   # a 3-pack listing shows units / 3, rounded down
        db.execute(
            text(
                "insert into ebay_qty_queue (store, ebay_item_id, product_id, target_qty) values (:s, :i, :p, :q) "
                "on conflict (store, ebay_item_id) where status = 'pending' do update set target_qty = excluded.target_qty"
            ),
            {"s": r.store, "i": r.item, "p": product_id, "q": avail},
        )
    try:   # a stock change on any channel also updates the Amazon listings of this product (never raises)
        from app.amazon_listings import enqueue_product as _amazon_enqueue

        _amazon_enqueue(db, product_id)
    except Exception:
        log.exception("could not queue Amazon quantities for product %s", product_id)
    return len(rows)


def queue_stock_push(db: Session, product_ids) -> None:
    """Call from any screen that changes a product's stock (receiving, a manual adjustment, a short pick, a cancelled
    order), in the same request and BEFORE its commit: queues a quantity update for every eBay listing of those
    products. The background loop sends them within about a minute. A held listing (Set 0 Qty) is released by the
    send step when stock on hand has gone up. Never raises, so a problem here cannot undo the stock change."""
    for pid in {int(p) for p in product_ids if p is not None}:
        try:
            with db.begin_nested():
                enqueue_product(db, pid)
        except Exception:
            log.exception("could not queue eBay quantity updates for product %s", pid)


def _hold_gate(db: Session, store: str, item: str, product_id: int, target: int) -> Optional[str]:
    """A listing the user set to 0 on purpose (Set 0 Qty) is HELD: sales of the product must not push stock back onto it.
    Returns a note when the listing is held (skip it), or None to go ahead. A hold is released, and the listing gets
    the available quantity, only when the product's stock ON HAND has gone up since the hold (stock received, a manual
    adjustment) and there is something available to sell. Stock on hand falling (a sale shipped) lowers the mark, so
    the next rise from there releases it. Cancelling an unshipped order changes only what is set aside, so it never
    releases a hold. If the hold cannot be read the push goes ahead as it always did."""
    try:
        _ensure_zero_table(db)
        with db.begin_nested():
            h = db.execute(
                text("select held_onhand from ebay_zero_qty where store = :s and item_id = :i and held"),
                {"s": store, "i": item},
            ).first()
            if not h:
                return None
            onhand = int(db.execute(text("select coalesce(quantity_on_hand, 0) from products where id = :p"), {"p": product_id}).scalar() or 0)
            mark = h.held_onhand if h.held_onhand is not None else 0
            if onhand > mark and target > 0:
                db.execute(text("delete from ebay_zero_qty where store = :s and item_id = :i"), {"s": store, "i": item})
                return None
            if onhand < mark:
                db.execute(
                    text("update ebay_zero_qty set held_onhand = :o where store = :s and item_id = :i"),
                    {"o": onhand, "s": store, "i": item},
                )
            return "Held at 0 (Set 0 Qty): not changed until more stock is received or adjusted"
    except Exception:
        log.exception("could not read the hold for %s", item)
        return None


def lower_hold_marks(db: Session, product_id: int) -> None:
    """Stock on hand just FELL for this product (a pick left the shelf). Lower the mark of every listing of it that is
    held at 0 (Set 0 Qty) to the new on-hand figure, so that stock received afterwards always counts as a rise and
    releases the hold. Without this the mark could stay above on hand after a shipment, and a small receipt would
    not lift the listing. Best effort, in a savepoint, never commits and never raises."""
    try:
        with db.begin_nested():
            db.execute(
                text(
                    "update ebay_zero_qty z set held_onhand = coalesce(p.quantity_on_hand, 0) "
                    "from channel_listings cl join products p on p.id = cl.product_id "
                    f"where p.id = :p and z.held and z.store = cl.store and z.item_id = {DIGITS.replace('external_id', 'cl.external_id')} "
                    "and coalesce(z.held_onhand, 0) > coalesce(p.quantity_on_hand, 0)"
                ),
                {"p": product_id},
            )
    except Exception:
        log.exception("could not lower the hold marks for product %s", product_id)


def _track_zero(db: Session, store: str, item: str, qty: int) -> None:
    """After a quantity push: a listing now at 0 goes on the zero-quantity list (so the keeper watches it); one with
    stock again comes off. A hold set by Set 0 Qty is left as it is."""
    try:
        _ensure_zero_table(db)
        with db.begin_nested():
            if qty == 0:
                db.execute(
                    text("insert into ebay_zero_qty (store, item_id) values (:s, :i) on conflict (store, item_id) do nothing"),
                    {"s": store, "i": item},
                )
            else:
                db.execute(text("delete from ebay_zero_qty where store = :s and item_id = :i"), {"s": store, "i": item})
    except Exception:
        log.exception("could not update the zero-quantity list for %s", item)


def run_queue(db: Session, store: str, limit: int = QTY_PER_RUN) -> dict:
    """Send the queued quantities to eBay (a few per check)."""
    flags = db.execute(
        text("select sales_qty_push_enabled as q, live_pushes_enabled as l from ebay_accounts where store = :s"), {"s": store}
    ).first()
    out = {"done": 0, "skipped": 0, "failed": 0}
    if not flags or not (flags.q and flags.l):
        return out
    rows = db.execute(
        text(
            "select id, ebay_item_id, product_id, target_qty, attempts from ebay_qty_queue "
            "where store = :s and status = 'pending' order by id limit :n"
        ),
        {"s": store, "n": limit},
    ).all()
    for r in rows:
        if r.product_id:
            from app.availability import listing_override, listing_pieces, packs

            target = packs(
                _available(db, r.product_id, listing_override(db, store, r.ebay_item_id)),
                listing_pieces(db, store, r.ebay_item_id),
            )
        else:
            target = r.target_qty
        held_note = _hold_gate(db, store, r.ebay_item_id, r.product_id, target) if r.product_id else None
        if held_note:
            db.execute(
                text(
                    "update ebay_qty_queue set status = 'skipped', attempts = attempts + 1, last_error = :n, "
                    "target_qty = :t, done_at = now() where id = :id"
                ),
                {"n": held_note, "t": target, "id": r.id},
            )
            db.commit()
            out["skipped"] += 1
            continue
        status, note = "done", None
        try:
            cur = _read_item(db, store, r.ebay_item_id)
            if cur.get("has_variations") or cur.get("status") != "Active" or cur.get("listing_type") not in (
                "FixedPriceItem", "StoresFixedPrice"
            ):
                status, note = "skipped", f"Not changed: {cur.get('status') or 'listing'} / {cur.get('listing_type') or ''}"
            elif cur["quantity_available"] != target:
                root = _trading(
                    db, store, "ReviseFixedPriceItem",
                    f"<Item><ItemID>{r.ebay_item_id}</ItemID><Quantity>{target + cur['quantity_sold']}</Quantity></Item>",
                )
                if _failed(root):
                    raise HTTPException(502, _first_message(root))
        except HTTPException as e:
            status, note = ("failed" if r.attempts + 1 >= QTY_MAX_ATTEMPTS else "pending"), str(e.detail)[:300]
        except Exception as e:  # never let one listing stop the rest
            status, note = ("failed" if r.attempts + 1 >= QTY_MAX_ATTEMPTS else "pending"), type(e).__name__
        if status == "done":
            _track_zero(db, store, r.ebay_item_id, target)
        db.execute(
            text(
                "update ebay_qty_queue set status = :st, attempts = attempts + 1, last_error = :n, "
                "target_qty = :t, done_at = case when :st in ('done','skipped','failed') then now() end where id = :id"
            ),
            {"st": status, "n": note, "t": target, "id": r.id},
        )
        db.commit()
        if status in out:
            out[status] += 1
    return out


# --------------------------------------------------------------------------
# one check of one store
# --------------------------------------------------------------------------
def _claim(db: Session, store: str) -> bool:
    r = db.execute(
        text(
            "update ebay_accounts set sales_lock_at = now() where store = :s "
            "and (sales_lock_at is null or sales_lock_at < now() - interval '10 minutes') returning store"
        ),
        {"s": store},
    ).first()
    db.commit()
    return r is not None


def poll_store(db: Session, store: str, days: Optional[int] = None) -> dict:
    """Check one store for new and changed orders. `days` = look back that far (history import)."""
    if not _claim(db, store):
        raise HTTPException(409, "A check for this store is already running. Try again in a minute.")
    summary = {"orders": 0, "new_lines": 0, "reserved": 0, "cancelled": 0, "unmatched": 0, "refunded": 0, "errors": 0, "fed": 0}
    error: Optional[str] = None
    started = _now()
    try:
        _ensure_tracking_cols(db)
        acct = db.execute(text("select sales_cursor from ebay_accounts where store = :s"), {"s": store}).first()
        if acct is None:
            raise HTTPException(404, "That store is not in the list.")
        if days:
            since, skip_shipped = started - timedelta(days=min(days, MAX_WINDOW_DAYS)), True
        elif acct.sales_cursor:
            since, skip_shipped = max(acct.sales_cursor - OVERLAP, started - timedelta(days=MAX_WINDOW_DAYS)), False
        else:
            since, skip_shipped = started - timedelta(days=FIRST_LOOKBACK_DAYS), True
        channel_id = _channel_id(db)
        changed: set = set()
        touched: list = []
        for o in _fetch_orders(db, store, since, started):
            try:
                ch, c = _save_order(db, store, o, channel_id, skip_shipped)
                db.commit()
                touched.append(c.pop("pk"))
                changed |= ch
                for k in ("orders", "new_lines", "reserved", "cancelled", "unmatched", "refunded"):
                    summary[k] += c[k]
            except Exception:
                db.rollback()
                summary["errors"] += 1
                log.exception("eBay order %s on %s could not be saved", o.get("id"), store)
        ch, c = _rematch(db, store, channel_id)
        changed |= ch
        summary["reserved"] += c["reserved"]
        for pid in changed:
            enqueue_product(db, pid)
        db.commit()
        fed = 0
        try:  # a problem here must never stop the sales themselves from being saved
            if _analytics_ready(db):
                everything = _api_rows(db, store.lower()) == 0
                fed = feed_analytics(db, store, None if everything else touched)
        except Exception:
            db.rollback()
            log.exception("sending %s orders to analytics failed", store)
        summary["fed"] = fed
        q = run_queue(db, store)
        msg = (
            f"{summary['orders']} orders checked, {summary['new_lines']} new lines, {summary['reserved']} set aside, "
            f"{summary['cancelled']} cancelled, {summary['refunded']} with refunds, {summary['unmatched']} not linked to a product, "
            f"{summary['fed']} orders sent to analytics"
        )
        if summary["errors"]:
            msg += f", {summary['errors']} could not be saved (see server log)"
        if q["done"] or q["failed"] or q["skipped"]:
            msg += f"; eBay quantities: {q['done']} updated, {q['skipped']} skipped, {q['failed']} failed"
        db.execute(
            text(
                "update ebay_accounts set sales_cursor = :c, sales_last_ok_at = now(), sales_last_summary = :m, "
                "sales_last_error = null where store = :s"
            ),
            {"c": started, "m": msg, "s": store},
        )
        db.commit()
        return {"ok": True, "summary": msg}
    except HTTPException as e:
        db.rollback()
        error = str(e.detail)[:400]
        raise
    except Exception as e:
        db.rollback()
        error = f"{type(e).__name__}: {str(e)[:300]}"
        raise HTTPException(500, error)
    finally:
        try:
            db.execute(
                text(
                    "update ebay_accounts set sales_last_polled_at = now(), sales_lock_at = null, "
                    "sales_last_error = coalesce(:e, sales_last_error) where store = :s"
                ),
                {"e": error, "s": store},
            )
            db.commit()
        except Exception:
            db.rollback()


def run_due() -> int:
    """Check every store whose own timer says it is due. Returns how many were checked."""
    db = _session_factory()()
    n = 0
    try:
        stores = [
            r.store
            for r in db.execute(
                text(
                    "select store from ebay_accounts where sales_polling_enabled and refresh_token_enc is not null "
                    "and (sales_last_polled_at is null or "
                    "     sales_last_polled_at + make_interval(mins => sales_poll_minutes) <= now())"
                )
            ).all()
        ]
        for s in stores:
            try:
                poll_store(db, s)
                n += 1
            except HTTPException:
                pass  # the reason is saved on the store (sales_last_error)
    finally:
        db.close()
    try:
        from app import dropship_auto  # new drop ship orders make their PO (only when its switch is on)

        dropship_auto.scan_if_enabled()
    except Exception:
        log.exception("the drop ship check after the eBay order check failed")
    return n


_alias_cleanup_day = None


def _cleanup_aliases_daily() -> None:
    """Once a day, from 08:00 UTC (3-4 a.m. in Charlotte), forget the old item numbers a relist replaced more than
    6 months ago (cleanup_ebay_item_aliases in ebay_item_aliases.sql holds the 6 months). If the server was asleep at
    that hour it simply runs the first time the timer wakes afterwards; running twice in a day does no harm."""
    global _alias_cleanup_day
    now = datetime.now(timezone.utc)
    if now.hour < 8 or _alias_cleanup_day == now.date():
        return
    _alias_cleanup_day = now.date()  # set first, so a failure is tried again tomorrow and not every 30 seconds
    db = _session_factory()()
    try:
        removed = db.execute(text("select cleanup_ebay_item_aliases()")).scalar()
        db.commit()
        if removed:
            log.info("removed %s old eBay item numbers replaced more than 6 months ago", removed)
    except Exception:
        db.rollback()
        log.warning("old item number cleanup did not run (has ebay_item_aliases.sql been run?)")
    finally:
        db.close()


def _drain_queues() -> None:
    """Send quantity updates that are waiting (queued by receiving, adjustments, sales...). 20 per store per pass."""
    db = _session_factory()()
    try:
        stores = [
            r.store
            for r in db.execute(text("select distinct store from ebay_qty_queue where status = 'pending'")).all()
        ]
        for st in stores:
            try:
                run_queue(db, st)
            except Exception:
                db.rollback()
                log.exception("sending queued eBay quantities for %s", st)
    finally:
        db.close()


def _loop() -> None:
    time.sleep(20)
    while True:
        try:
            run_due()
        except Exception:
            log.exception("eBay sales loop")
        try:
            _drain_queues()
        except Exception:
            log.exception("eBay quantity queue")
        try:
            _cleanup_aliases_daily()
        except Exception:
            log.exception("old item number cleanup")
        time.sleep(30)


_started = False


def start_background() -> None:
    """Called once when the API starts. Set EBAY_SALES_THREAD=0 to turn the built-in timer off."""
    global _started
    if _started or os.environ.get("EBAY_SALES_THREAD", "1") == "0":
        return
    _started = True
    threading.Thread(target=_loop, name="ebay-sales", daemon=True).start()


@public_router.get("/internal/ebay-sales/poll-due")
def run_due_public(x_poll_key: Optional[str] = Header(None), key: Optional[str] = Query(None)):
    """For an outside pinger (a free cron service). Wakes a sleeping server and checks any store that is due.
    Needs EBAY_POLL_SECRET set on the API; send it as ?key= or the X-Poll-Key header."""
    secret = os.environ.get("EBAY_POLL_SECRET", "")
    given = x_poll_key or key or ""
    if not secret or not hmac.compare_digest(secret.encode(), given.encode()):
        raise HTTPException(404, "Not found")
    return {"checked": run_due()}


# --------------------------------------------------------------------------
# the live feed into the analytics tables (analytics_ebay_orders / analytics_ebay_order_items)
# --------------------------------------------------------------------------
API_SOURCE = "api"


def _analytics_ready(db: Session) -> bool:
    return bool(db.execute(text("select to_regclass('public.analytics_ebay_orders') is not null")).scalar())


def _api_rows(db: Session, store_lc: str) -> int:
    return int(
        db.execute(
            text("select count(*) from analytics_ebay_orders where store = :s and source_file = :a"),
            {"s": store_lc, "a": API_SOURCE},
        ).scalar()
        or 0
    )


def _boundary(db: Session, store_lc: str):
    """Reports and eBay's order call may number orders differently. If report-imported orders cover days the
    order call also returned but NONE of the numbers match, only orders after the last report day are added, so
    nothing is counted twice. When the numbers do match, everything is added and a report simply overwrites."""
    mx = db.execute(
        text("select max(sale_date) from analytics_ebay_orders where store = :s and source_file is distinct from :a"),
        {"s": store_lc, "a": API_SOURCE},
    ).scalar()
    if mx is None:
        return None
    overlap = db.execute(
        text(
            "select count(*) from ebay_orders o where lower(o.store) = :s "
            "and coalesce(o.created_at_ebay, o.paid_at)::date <= :mx"
        ),
        {"s": store_lc, "mx": mx},
    ).scalar()
    if not overlap:
        return None
    matches = db.execute(
        text(
            "select count(*) from ebay_orders o join analytics_ebay_orders x on x.store = lower(o.store) "
            "and x.order_number = o.ebay_order_id and x.source_file is distinct from :a where lower(o.store) = :s"
        ),
        {"s": store_lc, "a": API_SOURCE},
    ).scalar()
    return None if matches else mx


def feed_analytics(db: Session, store: str, order_pks: Optional[list] = None) -> int:
    """Copy this store's paid eBay orders into the analytics tables (all of them when order_pks is None).
    Rows that came from an uploaded report are never changed. Refunds are real amounts from eBay, and an order
    that was cancelled or fully refunded counts as no sale (net 0). Returns how many orders were written."""
    if not _analytics_ready(db):
        return 0
    s_lc = store.lower()
    boundary = _boundary(db, s_lc)
    where, params = "lower(o.store) = :s and o.paid_at is not null", {"s": s_lc}
    if order_pks is not None:
        if not order_pks:
            return 0
        where += " and o.id = any(cast(:ids as bigint[]))"
        params["ids"] = list(order_pks)
    orders = db.execute(
        text(
            "select o.id, o.ebay_order_id, o.paid_at, o.created_at_ebay, o.shipped_at_ebay, o.buyer_username, "
            "o.buyer_state, o.buyer_country, o.shipping_charged, o.total, o.cancelled, o.refund_total, "
            "o.shipping_service, o.tax_total from ebay_orders o where " + where
        ),
        params,
    ).all()
    if not orders:
        return 0
    lines: dict[int, list] = {}
    for r in db.execute(
        text(
            "select order_pk, ebay_item_id, ebay_transaction_id, custom_label, title, quantity, unit_price "
            "from ebay_order_lines where order_pk = any(cast(:ids as bigint[])) order by order_pk, id"
        ),
        {"ids": [o.id for o in orders]},
    ).all():
        lines.setdefault(r.order_pk, []).append(r)

    recs, items = [], []
    for o in orders:
        ls = lines.get(o.id) or []
        sale = (o.created_at_ebay or o.paid_at).date()
        if not ls or (boundary and sale <= boundary):
            continue
        subtotal = sum(((l.unit_price or Decimal(0)) * l.quantity for l in ls), Decimal(0))
        shipping = o.shipping_charged or Decimal(0)
        gross = subtotal + shipping
        before = o.total if o.total and o.total > 0 else gross + (o.tax_total or Decimal(0))
        tax = o.tax_total if o.tax_total and o.tax_total > 0 else max(before - gross, Decimal(0))
        refunded = min(o.refund_total or Decimal(0), before)
        paid_ex_tax = max(before - tax, Decimal(0))      # what the buyer actually paid, items + shipping, no tax
        # Refunds are eBay's real amounts, never guessed from a gap between totals. A coupon or discount lowers
        # net sales (the buyer paid less) but is not called a refund.
        if o.cancelled or (refunded > 0 and refunded >= before - Decimal("0.01")):
            net, refund, after = Decimal(0), gross, Decimal(0)           # not a sale at all
        elif refunded > 0:
            share = min(paid_ex_tax / before, Decimal(1)) if before > 0 else Decimal(1)   # the part of it that was not tax
            refund = min(refunded * share, paid_ex_tax)
            net, after = min(paid_ex_tax - refund, gross), before - refunded
        else:
            net, refund, after = min(paid_ex_tax, gross), Decimal(0), before
        shipped = o.shipped_at_ebay.date() if o.shipped_at_ebay else None
        recs.append(
            {
                "store": s_lc, "order_number": o.ebay_order_id[:40], "sale_date": sale, "paid": o.paid_at.date(),
                "shipped": shipped, "bu": o.buyer_username, "bs": o.buyer_state, "bc": o.buyer_country,
                "lc": len(ls), "units": sum(l.quantity for l in ls), "sub": subtotal.quantize(Decimal("0.01")),
                "ship": shipping, "tax": tax.quantize(Decimal("0.01")), "total": after.quantize(Decimal("0.01")),
                "gross": gross.quantize(Decimal("0.01")), "net": net.quantize(Decimal("0.01")),
                "refund": refund.quantize(Decimal("0.01")), "svc": o.shipping_service,
                "dts": (shipped - sale).days if shipped and shipped >= sale else None, "src": API_SOURCE,
            }
        )
        for i, l in enumerate(ls, start=1):
            items.append(
                {
                    "store": s_lc, "order_number": o.ebay_order_id[:40], "line_no": i, "item": l.ebay_item_id,
                    "title": (l.title or "")[:300] or None, "label": (l.custom_label or "")[:200] or None,
                    "txn": l.ebay_transaction_id, "qty": l.quantity, "price": l.unit_price or Decimal(0),
                }
            )
    if not recs:
        return 0
    db.execute(
        text(
            """
            insert into analytics_ebay_orders
              (store, order_number, sale_date, paid_on_date, shipped_on_date, buyer_username, buyer_state, buyer_country,
               line_count, units, items_subtotal, shipping_charged, tax_collected, total_price, gross_sales, net_sales,
               refund_est, shipping_service, days_to_ship, source_file, imported_at)
            values (:store, :order_number, :sale_date, :paid, :shipped, :bu, :bs, :bc, :lc, :units, :sub, :ship, :tax,
                    :total, :gross, :net, :refund, :svc, :dts, :src, now())
            on conflict (store, order_number) do update set
              sale_date = excluded.sale_date, paid_on_date = excluded.paid_on_date,
              shipped_on_date = excluded.shipped_on_date,
              buyer_username = coalesce(excluded.buyer_username, analytics_ebay_orders.buyer_username),
              buyer_state = coalesce(excluded.buyer_state, analytics_ebay_orders.buyer_state),
              buyer_country = coalesce(excluded.buyer_country, analytics_ebay_orders.buyer_country),
              line_count = excluded.line_count, units = excluded.units, items_subtotal = excluded.items_subtotal,
              shipping_charged = excluded.shipping_charged, tax_collected = excluded.tax_collected,
              total_price = excluded.total_price, gross_sales = excluded.gross_sales, net_sales = excluded.net_sales,
              refund_est = excluded.refund_est, shipping_service = excluded.shipping_service,
              days_to_ship = excluded.days_to_ship, imported_at = now()
            where analytics_ebay_orders.source_file = 'api'
            """
        ),
        recs,
    )
    numbers = [r["order_number"] for r in recs]
    owned = {
        r.order_number
        for r in db.execute(
            text(
                "select order_number from analytics_ebay_orders where store = :s and source_file = 'api' "
                "and order_number in :n"
            ).bindparams(bindparam("n", expanding=True)),
            {"s": s_lc, "n": numbers},
        ).all()
    }
    if owned:
        db.execute(
            text("delete from analytics_ebay_order_items where store = :s and order_number in :n").bindparams(
                bindparam("n", expanding=True)
            ),
            {"s": s_lc, "n": sorted(owned)},
        )
        mine = [i for i in items if i["order_number"] in owned]
        if mine:
            db.execute(
                text(
                    "insert into analytics_ebay_order_items (store, order_number, line_no, item_number, item_title, "
                    "custom_label, transaction_id, quantity, unit_price) values (:store, :order_number, :line_no, "
                    ":item, :title, :label, :txn, :qty, :price) on conflict do nothing"
                ),
                mine,
            )
    db.commit()
    return len(owned)


# --------------------------------------------------------------------------
# scanning a part out for an eBay order (called from the Ship screen)
# --------------------------------------------------------------------------
def _take_line(db: Session, line, pid: int, take: int, email: str, ref: str, subs: Optional[dict] = None, alt: Optional[dict] = None) -> None:
    lock_products(db, [pid])
    res = db.execute(
        text("select id, quantity from stock_reservations where ebay_order_line_id = :l and status = 'reserved' for update"),
        {"l": line.id},
    ).first()
    if not res:
        return
    take = min(take, res.quantity)
    # units of this part filled from its approved alternative: the stock comes off the alternative, the original's shelf count is left alone
    from_alt = alt_share(alt, take)
    alt_tid = None
    if from_alt:
        _n, alt_tid = take_alternative_units(db, pid, alt["alt"], from_alt, ref, email)
    before = db.execute(text("select coalesce(quantity_on_hand, 0) from products where id = :id"), {"id": pid}).scalar()
    after = before if take - from_alt <= 0 else db.execute(
        text(
            "update products set quantity_on_hand = greatest(0, coalesce(quantity_on_hand, 0) - :t), updated_at = now() "
            "where id = :id returning quantity_on_hand"
        ),
        {"t": take - from_alt, "id": pid},
    ).scalar()
    if after == before and alt_tid and line.sales_transaction_id:
        db.execute(
            text("update sales_transactions set inventory_transaction_id = coalesce(inventory_transaction_id, :t) where id = :s"),
            {"t": alt_tid, "s": line.sales_transaction_id},
        )
    if after != before:
        lower_hold_marks(db, pid)
        tid = db.execute(
            text(
                "insert into inventory_transactions (product_id, transaction_type, quantity_change, reference, legacy_created_by) "
                "values (:p, 'Adjustment', :d, :ref, :by) returning id"
            ),
            {"p": pid, "d": after - before, "ref": f"Picked for eBay order {ref}", "by": email},
        ).scalar()
        if line.sales_transaction_id:
            db.execute(
                text("update sales_transactions set inventory_transaction_id = coalesce(inventory_transaction_id, :t) where id = :s"),
                {"t": tid, "s": line.sales_transaction_id},
            )
    # a kit has no stock of its own: its parts come off the single-part products; a swapped piece comes off its approved alternative
    take_kit_components(db, pid, take, ref, email, substitutions=subs or None)
    if res.quantity - take > 0:
        db.execute(text("update stock_reservations set quantity = quantity - :t where id = :id"), {"t": take, "id": res.id})
    else:
        db.execute(text("delete from stock_reservations where id = :id"), {"id": res.id})
        db.execute(text("update ebay_order_lines set state = 'picked', picked_at = now() where id = :l"), {"l": line.id})


def take_stock_for_reference(db: Session, reference: str, merged: dict, email: str) -> list[int]:
    """The parts in this scan-out leave the shelf for the eBay order with this number. Parts that are not
    on a reserved line of that order are ignored (the shipment is still recorded by the caller).
    Returns the line ids that were touched. Does not commit."""
    touched: list[int] = []
    for pid, m in merged.items():
        left = int(m["qty"])
        lines = db.execute(
            text(
                "select id, quantity, sales_transaction_id, ebay_order_id from ebay_order_lines "
                "where lower(ebay_order_id) = lower(:r) and product_id = :p and state = 'reserved' order by id"
            ),
            {"r": reference.strip(), "p": pid},
        ).all()
        for ln in lines:
            if left <= 0:
                break
            res_qty = db.execute(
                text("select coalesce(sum(quantity), 0) from stock_reservations where ebay_order_line_id = :l and status = 'reserved'"),
                {"l": ln.id},
            ).scalar()
            take = min(left, int(res_qty))
            if take > 0:
                _take_line(db, ln, pid, take, email, ln.ebay_order_id, m.get("subs"), m.get("alt"))
                left -= take
                touched.append(ln.id)
    return touched


# --------------------------------------------------------------------------
# admin screens: settings, sync now, the list of sales
# --------------------------------------------------------------------------
@router.get("/settings")
def get_settings_(db: Session = Depends(get_db)):
    rows = db.execute(
        text(
            """
            select a.store, a.display_name, (a.refresh_token_enc is not null) as authorized, a.live_pushes_enabled,
                   a.sales_polling_enabled, a.sales_poll_minutes, a.sales_last_polled_at, a.sales_last_ok_at,
                   a.sales_last_summary, a.sales_last_error, a.sales_qty_push_enabled,
                   (a.sales_lock_at is not null and a.sales_lock_at > now() - interval '10 minutes') as running,
                   (select count(*) from ebay_qty_queue q where q.store = a.store and q.status = 'pending') as qty_pending,
                   (select count(*) from ebay_qty_queue q where q.store = a.store and q.status = 'failed') as qty_failed,
                   (select count(*) from ebay_order_lines l where l.store = a.store and l.state = 'reserved') as set_aside,
                   (select count(*) from ebay_order_lines l where l.store = a.store and l.state = 'unmatched') as unmatched
            from ebay_accounts a order by a.store
            """
        )
    ).all()
    return {"stores": [dict(r._mapping) for r in rows]}


class SettingsIn(BaseModel):
    store: str
    sales_polling_enabled: Optional[bool] = None
    sales_poll_minutes: Optional[int] = Field(None, ge=1, le=1440)
    sales_qty_push_enabled: Optional[bool] = None


@router.put("/settings")
def put_settings(body: SettingsIn, db: Session = Depends(get_db)):
    a = db.execute(
        text("select store, (refresh_token_enc is not null) as authorized, live_pushes_enabled from ebay_accounts where lower(store) = lower(:s)"),
        {"s": body.store.strip()},
    ).first()
    if not a:
        raise HTTPException(404, "That store is not in the list.")
    sets, params = [], {"s": a.store}
    if body.sales_polling_enabled is not None:
        if body.sales_polling_enabled and not a.authorized:
            raise HTTPException(409, "Connect this store to eBay first.")
        sets.append("sales_polling_enabled = :pe")
        params["pe"] = body.sales_polling_enabled
    if body.sales_poll_minutes is not None:
        sets.append("sales_poll_minutes = :pm")
        params["pm"] = body.sales_poll_minutes
    if body.sales_qty_push_enabled is not None:
        if body.sales_qty_push_enabled and not a.live_pushes_enabled:
            raise HTTPException(409, "Turn Live pushes ON for this store first (it is the master switch for changing eBay).")
        sets.append("sales_qty_push_enabled = :qp")
        params["qp"] = body.sales_qty_push_enabled
    if not sets:
        return {"ok": True}
    db.execute(text(f"update ebay_accounts set {', '.join(sets)}, updated_at = now() where store = :s"), params)
    db.commit()
    return {"ok": True}


class PollIn(BaseModel):
    store: str
    days: Optional[int] = Field(None, ge=1, le=MAX_WINDOW_DAYS)


@router.post("/poll-now")
def poll_now(body: PollIn, db: Session = Depends(get_db)):
    a = db.execute(text("select store from ebay_accounts where lower(store) = lower(:s)"), {"s": body.store.strip()}).first()
    if not a:
        raise HTTPException(404, "That store is not in the list.")
    return poll_store(db, a.store, body.days)


class StoreIn(BaseModel):
    store: str


@router.post("/queue/run")
def queue_run(body: StoreIn, db: Session = Depends(get_db)):
    a = db.execute(text("select store from ebay_accounts where lower(store) = lower(:s)"), {"s": body.store.strip()}).first()
    if not a:
        raise HTTPException(404, "That store is not in the list.")
    return run_queue(db, a.store, QTY_PER_RUN)


@router.post("/feed-analytics")
def feed_analytics_now(body: StoreIn, db: Session = Depends(get_db)):
    """Send EVERY saved paid order of this store to the analytics tables again (uploaded-report rows are never changed)."""
    a = db.execute(text("select store from ebay_accounts where lower(store) = lower(:s)"), {"s": body.store.strip()}).first()
    if not a:
        raise HTTPException(404, "That store is not in the list.")
    if not _analytics_ready(db):
        raise HTTPException(409, "The analytics tables don't exist yet. Run analytics_ebay_tables.sql first.")
    try:
        return {"ok": True, "sent": feed_analytics(db, a.store, None)}
    except Exception:
        db.rollback()
        log.exception("sending %s orders to analytics failed", a.store)
        raise HTTPException(500, "That did not work and nothing was changed.")


_LINE_SORTS = {
    "date": "coalesce(l.sale_date, l.created_at)",
    "store": "l.store",
    "order": "l.ebay_order_id",
    "item": "coalesce(nullif(l.custom_label, ''), l.ebay_item_id)",
    "title": "coalesce(l.title, p.title)",
    "sku": "nullif(p.sku, 'EI-0000000')",
    "qty": "l.quantity",
    "price": "l.unit_price",
    "state": "l.state",
}


@router.get("/lines")
def lines(
    store: str = "",
    state: str = "",
    q: str = "",
    sort: str = "date",
    dir: str = "desc",
    date_from: str = "",
    date_to: str = "",
    offset: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=200),
    db: Session = Depends(get_db),
):
    """The Orders page: every order line, read only. date_from / date_to (YYYY-MM-DD, both days included)."""
    return _query_lines(db, store, state, q, sort, dir, offset, limit, date_from, date_to)


# Picked orders that were never marked shipped here stop showing after this many days (keeps old history out of the list).
AWAITING_SHIP_DAYS = 30


@ship_router.get("/lines")
@needs("inventory.ship")
def ship_lines(
    q: str = "",
    sort: str = "date",
    dir: str = "asc",
    awaiting_ship: bool = False,
    offset: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=200),
    db: Session = Depends(get_db),
):
    """The Inventory screen: lines whose parts are still set aside (not picked, not released, not cancelled).
    awaiting_ship=true also returns lines that are picked but whose order is not shipped yet (the open-order screen needs them
    for the label and Mark shipped steps)."""
    return _query_lines(db, "", "open" if awaiting_ship else "reserved", q, sort, dir, offset, limit)


@ship_router.get("/to-pick-count")
@needs("inventory.ship")
def to_pick_count(db: Session = Depends(get_db)):
    """How many eBay orders still have parts set aside (the red badge on Inventory > Pick & ship)."""
    n = db.execute(text("select count(distinct ebay_order_id) from ebay_order_lines where state = 'reserved'")).scalar()
    total = int(n or 0)
    try:  # Amazon orders waiting to be picked count on the same badge; never let a missing Amazon table break eBay's count
        a = db.execute(text("select count(distinct amazon_order_id) from amazon_order_lines where state = 'reserved'")).scalar()
        total += int(a or 0)
    except Exception:
        db.rollback()
    return {"orders": total, "ebay": int(n or 0), "amazon": total - int(n or 0)}


def _query_lines(
    db: Session, store: str, state: str, q: str, sort: str, dir: str, offset: int, limit: int,
    date_from: str = "", date_to: str = "",
):
    _ensure_tracking_cols(db)
    where, params = ["true"], {"lim": limit, "off": offset}
    for key, raw, op in (("df", date_from, ">="), ("dt", date_to, "<")):
        if raw.strip():
            try:
                d = date.fromisoformat(raw.strip())
            except ValueError:
                raise HTTPException(422, "Dates must look like 2026-11-07.")
            params[key] = d if key == "df" else d + timedelta(days=1)  # "to" includes the whole last day
            where.append(f"coalesce(l.sale_date, l.created_at) {op} :{key}")
    if store.strip():
        where.append("l.store = :store")
        params["store"] = store.strip()
    if state.strip() == "open":  # set aside, or picked and still waiting to be shipped
        where.append(
            "(l.state = 'reserved' or (l.state = 'picked' and o.shipped_at_ebay is null and not coalesce(o.cancelled, false) "
            f"and l.picked_at > now() - interval '{AWAITING_SHIP_DAYS} days'))"
        )
    elif state.strip():
        where.append("l.state = :state")
        params["state"] = state.strip()
    if q.strip():
        where.append(
            "(l.ebay_order_id ilike :q or l.ebay_item_id ilike :q or l.custom_label ilike :q or l.title ilike :q "
            "or p.title ilike :q or p.sku ilike :q or o.tracking_number ilike :q)"
        )
        params["q"] = f"%{q.strip()}%"
    col = _LINE_SORTS.get(sort, _LINE_SORTS["date"])
    direction = "asc" if dir == "asc" else "desc"
    w = " and ".join(where)
    total = db.execute(
        text(
            "select count(*) from ebay_order_lines l join ebay_orders o on o.id = l.order_pk "
            f"left join products p on p.id = l.product_id where {w}"
        ),
        params,
    ).scalar()
    rows = db.execute(
        text(
            f"""
            select l.id, l.store, l.ebay_order_id, l.ebay_item_id, l.custom_label, coalesce(l.title, p.title) as title, l.quantity,
                   coalesce(l.pieces_per_sale, 1) as pieces_per_sale, l.quantity * coalesce(l.pieces_per_sale, 1) as units,
                   l.unit_price, l.state, l.product_id, nullif(p.sku, 'EI-0000000') as sku, coalesce(l.sale_date, l.created_at) as sale_date,
                   o.id as order_pk, o.cancelled, o.refund_total, o.shipped_at_ebay, o.tracking_number,
                   o.tracking_carrier, o.shipping_service,
                   o.ship_name, o.ship_street1, o.ship_street2, o.ship_city, o.ship_state,
                   o.ship_zip, o.ship_country, o.ship_via_hub
            from ebay_order_lines l
            join ebay_orders o on o.id = l.order_pk
            left join products p on p.id = l.product_id
            where {w}
            order by {col} {direction} nulls last, l.id desc
            limit :lim offset :off
            """
        ),
        params,
    ).all()
    items = [dict(r._mapping) for r in rows]
    # each part's main photo, the same one the Products list shows (one query for the page)
    thumbs: dict = {}
    pids = sorted({i["product_id"] for i in items if i["product_id"]})
    if pids:
        try:
            for t in db.execute(
                text(
                    "select distinct on (product_id) product_id, image_key, source_url from product_photos "
                    "where product_id = any(cast(:ids as bigint[])) order by product_id, is_primary desc, sort_order, id"
                ),
                {"ids": pids},
            ).all():
                thumbs[t.product_id] = thumb_url(t.image_key) or t.source_url
        except Exception:
            db.rollback()  # the list must work without photos
    # the photo of the listing that sold (its own picture, e.g. the right color); the product's main photo when it has none
    sold = listing_thumbs(db, [i.get("ebay_item_id") for i in items])
    for i in items:
        i["thumb"] = pick_thumb(sold, i.get("ebay_item_id"), thumbs.get(i["product_id"]))
    # EIO number of each order (made now if it has none), numbered oldest sale first
    oldest_first = sorted(items, key=lambda d: (d["sale_date"] is None, d["sale_date"]))
    eios = order_activity.eio_numbers(db, [("eBay", d["ebay_order_id"]) for d in oldest_first])
    for d in items:
        d["eio"] = eios.get(("eBay", str(d["ebay_order_id"]).strip()))
    return {"total": total, "items": items}


# --------------------------------------------------------------------------
# tracking and "mark shipped" (one order at a time, from the Orders / Inventory screens)
# --------------------------------------------------------------------------
CARRIERS = {"usps": "USPS", "ups": "UPS", "fedex": "FedEx", "dhl": "DHL", "other": "Other"}
_TRACK_OK = re.compile(r"^[A-Za-z0-9\-]{6,60}$")


def _order_row(db: Session, order_pk: int):
    r = db.execute(
        text(
            "select id, store, ebay_order_id, cancelled, shipped_at_ebay, tracking_number, tracking_carrier "
            "from ebay_orders where id = :i"
        ),
        {"i": order_pk},
    ).first()
    if not r:
        raise HTTPException(404, "That order is not in the list.")
    return r


_ADDR_UPDATE = (
    "update ebay_orders set ship_name = coalesce(:n, ship_name), ship_street1 = coalesce(:s1, ship_street1), "
    "ship_street2 = coalesce(:s2, ship_street2), ship_city = coalesce(:c, ship_city), "
    "ship_state = coalesce(:st, ship_state), ship_zip = coalesce(:z, ship_zip), "
    "ship_country = coalesce(:co, ship_country), ship_via_hub = coalesce(:h, ship_via_hub), "
    "shipping_service = coalesce(:sv, shipping_service) where id = :i"
)


def _address_params(o: dict, order_pk: int) -> dict:
    return {
        "n": o.get("ship_name"), "s1": o.get("street1"), "s2": o.get("street2"), "c": o.get("city"),
        "st": o.get("ship_state"), "z": o.get("ship_zip"), "co": o.get("ship_country"), "h": o.get("via_hub"),
        "sv": o.get("ship_service"), "i": order_pk,
    }


@ship_router.post("/backfill-address")
@needs("inventory.ship")
def backfill_address(db: Session = Depends(get_db)):
    """Orders still waiting to be picked that were saved before the ship-to address was kept: ask eBay for the address
    of up to 40 of them (20 per call) and save it. The Pick & ship screen calls this by itself when it sees one."""
    _ensure_tracking_cols(db)
    rows = db.execute(
        text(
            "select distinct o.id, o.store, o.ebay_order_id from ebay_orders o "
            "join ebay_order_lines l on l.order_pk = o.id "
            "where l.state = 'reserved' and not o.cancelled and o.ship_street1 is null limit 40"
        )
    ).all()
    by_store: dict[str, list] = {}
    for r in rows:
        by_store.setdefault(r.store, []).append(r)
    done = 0
    for st, items in by_store.items():
        for i in range(0, len(items), 20):
            chunk = items[i : i + 20]
            ids = "".join(f"<OrderID>{escape(r.ebay_order_id)}</OrderID>" for r in chunk)
            root = _trading(
                db, st, "GetOrders",
                f"<DetailLevel>ReturnAll</DetailLevel><OrderIDArray>{ids}</OrderIDArray><OrderRole>Seller</OrderRole>",
            )
            if _failed(root):
                raise HTTPException(502, _first_message(root))
            got = {o["id"]: o for o in _parse_orders(root)}
            for r in chunk:
                o = got.get(r.ebay_order_id)
                if o and o.get("street1"):
                    db.execute(text(_ADDR_UPDATE), _address_params(o, r.id))
                    done += 1
            db.commit()
    return {"updated": done}


@ship_router.post("/orders/{order_pk}/refresh-tracking")
@router.post("/orders/{order_pk}/refresh-tracking")
@needs("inventory.ship")
def refresh_tracking(order_pk: int, db: Session = Depends(get_db)):
    """Ask eBay about this one order: pick up its tracking number (a label bought on eBay adds it) and shipped time."""
    _ensure_tracking_cols(db)
    od = _order_row(db, order_pk)
    root = _trading(
        db, od.store, "GetOrders",
        f"<DetailLevel>ReturnAll</DetailLevel><OrderIDArray><OrderID>{escape(od.ebay_order_id)}</OrderID></OrderIDArray>"
        "<OrderRole>Seller</OrderRole>",
    )
    if _failed(root):
        raise HTTPException(502, _first_message(root))
    found = next((o for o in _parse_orders(root) if o["id"] == od.ebay_order_id), None)
    if found is None:
        raise HTTPException(404, "eBay did not return that order.")
    db.execute(
        text(
            "update ebay_orders set tracking_number = coalesce(:tn, tracking_number), "
            "tracking_carrier = coalesce(:tc, tracking_carrier), "
            "shipped_at_ebay = coalesce(:sh, shipped_at_ebay), tracking_checked_at = now(), updated_at = now() "
            "where id = :i"
        ),
        {"tn": found["tracking_number"], "tc": found["tracking_carrier"], "sh": found["shipped"], "i": order_pk},
    )
    if found.get("street1"):
        db.execute(text(_ADDR_UPDATE), _address_params(found, order_pk))
    db.commit()
    return {
        "tracking_number": found["tracking_number"] or od.tracking_number,
        "tracking_carrier": found["tracking_carrier"] or od.tracking_carrier,
        "shipped": bool(found["shipped"] or od.shipped_at_ebay),
        "found": bool(found["tracking_number"]),
    }


class BackfillIn(BaseModel):
    store: str = ""


@router.post("/backfill-tracking")
def backfill_tracking(body: BackfillIn, db: Session = Depends(get_db)):
    """Orders eBay already shows as shipped but we have no tracking for (shipped before tracking was saved here):
    ask eBay about up to 100 of them (20 per call), newest first. Each is looked at once; an order that really has no
    tracking on eBay (label bought elsewhere, never uploaded) is not asked about again."""
    _ensure_tracking_cols(db)
    where, params = "shipped_at_ebay is not null and tracking_number is null and not cancelled and tracking_checked_at is null", {}
    if body.store.strip():
        where += " and store = :s"
        params["s"] = body.store.strip()
    rows = db.execute(
        text(f"select id, store, ebay_order_id from ebay_orders where {where} order by shipped_at_ebay desc limit 100"), params
    ).all()
    by_store: dict[str, list] = {}
    for r in rows:
        by_store.setdefault(r.store, []).append(r)
    found = checked = 0
    for st, items in by_store.items():
        for i in range(0, len(items), 20):
            chunk = items[i : i + 20]
            ids = "".join(f"<OrderID>{escape(r.ebay_order_id)}</OrderID>" for r in chunk)
            root = _trading(
                db, st, "GetOrders",
                f"<DetailLevel>ReturnAll</DetailLevel><OrderIDArray>{ids}</OrderIDArray><OrderRole>Seller</OrderRole>",
            )
            if _failed(root):
                raise HTTPException(502, _first_message(root))
            got = {o["id"]: o for o in _parse_orders(root)}
            for r in chunk:
                o = got.get(r.ebay_order_id)
                db.execute(
                    text(
                        "update ebay_orders set tracking_number = coalesce(:tn, tracking_number), "
                        "tracking_carrier = coalesce(:tc, tracking_carrier), tracking_checked_at = now() where id = :i"
                    ),
                    {"tn": o and o["tracking_number"], "tc": o and o["tracking_carrier"], "i": r.id},
                )
                checked += 1
                found += 1 if o and o["tracking_number"] else 0
            db.commit()
    left = db.execute(text(f"select count(*) from ebay_orders where {where}"), params).scalar()
    return {"checked": checked, "found": found, "remaining": left}


class ShipIn(BaseModel):
    carrier: str = Field(min_length=2, max_length=20)
    tracking_number: str = Field(min_length=1, max_length=80)


@ship_router.post("/orders/{order_pk}/ship")
@router.post("/orders/{order_pk}/ship")
@needs("inventory.ship")
def mark_shipped(order_pk: int, body: ShipIn, db: Session = Depends(get_db), user: AuthUser = Depends(current_user)):
    """Tell eBay this order shipped, with its tracking number. eBay marks it shipped and notifies the buyer."""
    _ensure_tracking_cols(db)
    od = _order_row(db, order_pk)
    if od.cancelled:
        raise HTTPException(409, "That order is cancelled.")
    carrier = CARRIERS.get(body.carrier.strip().lower())
    if not carrier or carrier == "Other":
        carrier = body.carrier.strip()[:20]
    tracking = re.sub(r"\s+", "", body.tracking_number)
    if not _TRACK_OK.match(tracking):
        raise HTTPException(422, "The tracking number should be 6 to 60 letters, numbers or dashes, with no spaces.")
    root = _trading(
        db, od.store, "CompleteSale",
        f"<OrderID>{escape(od.ebay_order_id)}</OrderID><Shipped>true</Shipped>"
        "<Shipment><ShipmentTrackingDetails>"
        f"<ShipmentTrackingNumber>{escape(tracking)}</ShipmentTrackingNumber>"
        f"<ShippingCarrierUsed>{escape(carrier)}</ShippingCarrierUsed>"
        "</ShipmentTrackingDetails></Shipment>",
    )
    if _failed(root):
        raise HTTPException(502, f"eBay did not accept it: {_first_message(root)}")
    db.execute(
        text(
            "update ebay_orders set tracking_number = :tn, tracking_carrier = :tc, "
            "shipped_at_ebay = coalesce(shipped_at_ebay, now()), updated_at = now() where id = :i"
        ),
        {"tn": tracking, "tc": carrier, "i": order_pk},
    )
    order_activity.log_action(db, user, "tracking_shipped", "eBay", od.ebay_order_id, f"{carrier} {tracking}")
    db.commit()
    return {"ok": True, "tracking_number": tracking, "tracking_carrier": carrier}


@ship_router.post("/lines/{line_id}/pick")
@router.post("/lines/{line_id}/pick")
@needs("inventory.ship")
def pick_line(line_id: int, db: Session = Depends(get_db), user: AuthUser = Depends(current_user)):
    """Take this line's parts off the shelf now, without scanning (the part has left the building)."""
    ln = db.execute(
        text(
            "select id, product_id, quantity * coalesce(pieces_per_sale, 1) as quantity, sales_transaction_id, ebay_order_id, state "
            "from ebay_order_lines where id = :l"
        ),
        {"l": line_id},
    ).first()
    if not ln or ln.state != "reserved" or not ln.product_id:
        raise HTTPException(409, "Only a line whose parts are set aside can be marked picked.")
    try:
        _take_line(db, ln, ln.product_id, ln.quantity, user.email, ln.ebay_order_id)
        order_activity.log_action(
            db, user, "picked", "eBay", ln.ebay_order_id,
            order_activity.parts_summary(db, {ln.product_id: ln.quantity}) + " (marked picked without scanning)",
        )
        db.commit()
    except Exception:
        db.rollback()
        raise HTTPException(500, "That did not work and nothing was changed.")
    return {"ok": True}


@ship_router.post("/lines/{line_id}/release")
@router.post("/lines/{line_id}/release")
@needs("inventory.ship")
def release_line(line_id: int, db: Session = Depends(get_db), user: AuthUser = Depends(current_user)):
    """Stop setting these parts aside WITHOUT changing the shelf count (use when the sale should not hold stock)."""
    ln = db.execute(
        text("select id, product_id, quantity * coalesce(pieces_per_sale, 1) as quantity, ebay_order_id, state from ebay_order_lines where id = :l for update"), {"l": line_id}
    ).first()
    if not ln or ln.state != "reserved":
        raise HTTPException(409, "Only a line whose parts are set aside can be released.")
    db.execute(text("delete from stock_reservations where ebay_order_line_id = :l"), {"l": line_id})
    db.execute(text("update ebay_order_lines set state = 'history' where id = :l"), {"l": line_id})
    if ln.product_id:
        enqueue_product(db, ln.product_id)
    order_activity.log_action(
        db, user, "released", "eBay", ln.ebay_order_id,
        (order_activity.parts_summary(db, {ln.product_id: ln.quantity}) if ln.product_id else "") + " (parts no longer set aside; shelf count unchanged)",
    )
    db.commit()
    return {"ok": True}


class LinePiecesIn(BaseModel):
    pieces: int = Field(..., ge=1, le=999)


@ship_router.post("/lines/{line_id}/pieces")
@router.post("/lines/{line_id}/pieces")
@needs("inventory.ship")
def set_line_pieces(line_id: int, body: LinePiecesIn, db: Session = Depends(get_db), user: AuthUser = Depends(current_user)):
    """Correct PIECES PER SALE on ONE order line that is still set aside and has NOT been picked at all (a 5-pack that came in
    while the listing still said 1). Sets the line's own number, changes how many units are set aside to quantity x pieces, and
    keeps the sale's cost in step. Refused for a line that is partly or fully picked, for a drop shipped order (its PO is already
    made) and for a kit (its quantities come from its parts). Nothing else is touched."""
    ln = db.execute(
        text(
            "select id, product_id, quantity, coalesce(pieces_per_sale, 1) as pieces, ebay_order_id, state, sales_transaction_id "
            "from ebay_order_lines where id = :l for update"
        ),
        {"l": line_id},
    ).first()
    if not ln or ln.state != "reserved" or not ln.product_id:
        raise HTTPException(409, "Only a line whose parts are set aside, and not picked yet, can be changed.")
    if db.execute(text("select 1 from dropship_jobs where ebay_order_id = :o limit 1"), {"o": ln.ebay_order_id}).first():
        raise HTTPException(409, "This order is drop shipped, so its PO is already made and the pieces cannot be changed here.")
    if body.pieces != 1 and db.execute(
        text("select (select count(*) from product_kit_parts k where k.product_id = :p) >= 2"), {"p": ln.product_id}
    ).scalar():
        raise HTTPException(409, "This product is a kit. A kit takes its quantities from its parts, so pieces per sale stays 1.")
    if body.pieces == ln.pieces:
        return {"ok": True, "pieces": ln.pieces, "units": int(ln.quantity or 0) * int(ln.pieces)}
    lock_products(db, [ln.product_id])
    res = db.execute(
        text("select id, quantity from stock_reservations where ebay_order_line_id = :l and status = 'reserved' for update"),
        {"l": line_id},
    ).first()
    old_units = int(ln.quantity or 0) * int(ln.pieces)
    if not res or int(res.quantity) != old_units:
        raise HTTPException(409, "Part of this line has already been picked, so its pieces cannot be changed. Finish or release the line instead.")
    new_units = int(ln.quantity or 0) * body.pieces
    db.execute(text("update stock_reservations set quantity = :q where id = :id"), {"q": new_units, "id": res.id})
    db.execute(text("update ebay_order_lines set pieces_per_sale = :n where id = :l"), {"n": body.pieces, "l": line_id})
    if ln.sales_transaction_id:
        db.execute(
            text(
                "update sales_transactions set unit_cost_at_sale = "
                "(select nullif(to_jsonb(p)->>'cost', '')::numeric * :n from products p where p.id = :p) where id = :s"
            ),
            {"n": body.pieces, "p": ln.product_id, "s": ln.sales_transaction_id},
        )
    enqueue_product(db, ln.product_id)
    order_activity.log_action(
        db, user, "pieces_changed", "eBay", ln.ebay_order_id,
        order_activity.parts_summary(db, {ln.product_id: new_units}) + f" (pieces per sale {ln.pieces} -> {body.pieces}; {new_units} set aside)",
    )
    db.commit()
    return {"ok": True, "pieces": body.pieces, "units": new_units}


class BulkLinesIn(BaseModel):
    order_ids: list[str] = Field(..., min_length=1, max_length=100)
    action: Literal["pick", "release"]


@ship_router.post("/lines/bulk")
def bulk_lines(body: BulkLinesIn, db: Session = Depends(get_db), user: AuthUser = Depends(current_user)):
    """ADMIN ONLY (no @needs on purpose: a route in this router without it is closed to employees).
    Mark picked / Release for EVERY set-aside line of the chosen eBay orders, in one go. Each line goes through the same
    code as the single-line buttons, one at a time, so a line that cannot be done is reported and the rest still are."""
    ids = list(dict.fromkeys(i.strip() for i in body.order_ids if i and i.strip()))
    rows = db.execute(
        text("select id, ebay_order_id from ebay_order_lines where state = 'reserved' and ebay_order_id = any(cast(:ids as text[])) order by id"),
        {"ids": ids},
    ).all()
    one = pick_line if body.action == "pick" else release_line
    lines_done, orders_done, failed = 0, set(), []
    for r in rows:
        try:
            one(r.id, db, user)
            lines_done += 1
            orders_done.add(r.ebay_order_id)
        except HTTPException as e:
            db.rollback()
            failed.append({"order_id": r.ebay_order_id, "detail": str(e.detail)})
        except Exception:
            db.rollback()
            log.exception("bulk %s failed for order line %s", body.action, r.id)
            failed.append({"order_id": r.ebay_order_id, "detail": "That did not work and nothing was changed."})
    return {"lines": lines_done, "orders": len(orders_done), "skipped": len(ids) - len({r.ebay_order_id for r in rows}), "failed": failed}
