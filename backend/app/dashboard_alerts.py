"""
Dashboard messages: the few things that need a person's eyes, shown across the top of the admin Dashboard in colors by importance.

  GET /admin/dashboard/alerts   [{id, level, title, detail, href, items: [{label, text, href}]}], most important first

LEVELS (the colors on the Dashboard)
  critical  red     money or customers are at risk right now (an order that needs a decision, drop ship stopped, a kit that cannot be made)
  warning   orange  something is getting low or out of date; fix it soon
  notice    yellow  worth knowing
  info      blue    the guard rail or another automatic rule did something

EVERY check is independent: one that fails (a table that does not exist yet, a slow query) is logged and skipped, it never hides the others.
The response lists the ones that failed ("failed"), and the Dashboard shows them, so a broken check is not mistaken for "nothing to report".
Nothing here changes data.

THE KIT-PART MESSAGE
  A kit is made from our own single-part products. When ONE of its parts is getting low on our shelf (the kits we can still make from that part
  is at or under "alert_kit_own_max", default 3) AND the distributor has few left too (kits' worth at Indiana + Nevada at or under
  "alert_kit_dist_max", default 10), the kit is about to run out with no easy way to refill it. Both numbers are settings on the Drop ship page.
  It goes RED when the kit can already not be made and the distributor has none of that part either.

THE ALTERNATIVES MESSAGE (yellow, "notice")
  Two single-part products that stand in for each other (Inventory > Alternatives) share one pool of stock. When that POOL is low on our shelf
  AND low at the distributor, one of the two is about to run out with no easy way to refill it, so order the one the distributor still has.
  Both sides are counted in units of the first product (qty_ratio = units of B per unit of A):
    our shelf  = free A + free B / ratio          (free = on hand minus what is set aside for orders)
    distributor = A at Indiana + Nevada + B at Indiana + Nevada / ratio
  It shows when our shelf <= "alert_kit_own_max" and the distributor <= "alert_kit_dist_max" (the same two settings as the kit message, on the
  Drop ship page), at least one of the two is matched to the distributor, and the part is still in play (listed, published, or in a kit that is).
  It is always yellow: the red / orange kit message already covers a kit that cannot be made.

THE CUSTOM LABEL MESSAGES (eBay, active listings only)
  Orders find their product by the listing's item number, never by the label, so a wrong label does not break an order. But the label
  is what shows on eBay's reports and what the order lines keep, and one push from the product page sends the PRODUCT's label to every
  listing under it. Two messages, using the same saved copy of each listing's label that the eBay Listings page shows (uploaded report,
  then the eBay lookup):
    "label_differs"  orange  the listing's label is not the label of the product it is linked to (case and outer spaces ignored)
    "label_blank"    yellow  the listing has no custom label on eBay
  A listing we hold no saved copy of at all is skipped: its label is unknown, not blank. Fix on eBay Listings > "Update eBay label".

THE "ENDED BUT IN STOCK" MESSAGE
  "ended_in_stock"  yellow  a product with at least one ended eBay listing that has NOT been brought back (no active listing of the same product in the same
    store and title; a relist on eBay leaves the old ended row next to the new item number) that the distributor can supply now.
    A single part qualifies when the distributor has at least the pieces one sale needs. A kit qualifies when EVERY piece has that
    many; a piece the distributor is out of still passes when an approved alternative (part_alternatives, straight 1-for-1 pair) has
    them at the distributor. The distributor's stock is the raw feed count: Automatic Distributors Indiana + Nevada, Rocky Mountain
    ATV's total. The safety margin and our own shelf are not counted. The kits' worth shown is the scarcest piece, own plus alternative.
"""
import logging
from urllib.parse import quote
import os
import time
from typing import Optional

from fastapi import APIRouter, Depends
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.auth import needs, require_route_access
from app.availability import (
    RM_SUPPLIER,
    SUPPLIER,
    _ACTIVE_LISTING,
    _int_setting,
    available_sql,
    dist_sql,
    dist_usable_sql,
    linked_sql,
    replaced_listing_ids,
)
from app.database import get_db
from app.stock import same_part_sql, set_aside_sql

log = logging.getLogger(__name__)
router = APIRouter(prefix="/dashboard", tags=["admin-dashboard"], dependencies=[Depends(require_route_access)])

ORDER = {"critical": 0, "warning": 1, "notice": 2, "info": 3}
READ = ("products.view", "inventory.ship", "inventory.purchase")
MAX_ITEMS = 500  # every item is sent; the Dashboard shows them in a scrolling list


def _alert(id_: str, level: str, title: str, detail: str = "", href: Optional[str] = None, items: Optional[list] = None) -> dict:
    return {"id": id_, "level": level, "title": title, "detail": detail, "href": href, "items": (items or [])[:MAX_ITEMS], "more": max(0, len(items or []) - MAX_ITEMS)}


def _urgent_orders(db: Session) -> Optional[dict]:
    from app import fulfillment

    found = fulfillment.urgent_orders(db)
    if not found:
        return None
    items = [{"label": k.replace("|", " "), "text": (v[0] if v else "")[:220], "href": "/admin/inventory"} for k, v in sorted(found.items(), key=lambda kv: (not (kv[1] and kv[1][0]), (kv[1][0].split(":")[0].strip().lower() if kv[1] and kv[1][0] else ""), kv[0]))]  # by the SKU each reason starts with
    n = len(found)
    return _alert(
        "urgent_orders", "critical",
        f"{n} order{'s' if n != 1 else ''} need{'' if n != 1 else 's'} a decision now",
        "Paid orders our shelf cannot fill, or that take a big share of what the distributor has. Choose drop ship or ship from our stock on Pick & ship.",
        "/admin/inventory", items,
    )


def _dropship_problems(db: Session) -> Optional[dict]:
    rows = db.execute(
        text(
            "select ebay_order_id, stage, problem, channel from dropship_jobs "
            "where stage not in ('done', 'dismissed') and (problem is not null or stage in ('problem', 'return_needed')) "
            "order by updated_at desc limit 40"
        )
    ).all()
    if not rows:
        return None
    items = [
        {"label": f"{r.channel or 'ebay'} {r.ebay_order_id}", "text": (r.problem or r.stage or "")[:220], "href": "/admin/dropship"}
        for r in rows
    ]
    n = len(rows)
    return _alert(
        "dropship_problems", "critical",
        f"{n} drop ship order{'s' if n != 1 else ''} stopped and need{'' if n != 1 else 's'} you",
        "The automatic chain stopped on these and will not retry by itself. Open Drop ship > Orders for the reason and the way out.",
        "/admin/dropship", items,
    )


def _dropship_health(db: Session) -> Optional[dict]:
    from app import dropship_auto

    h = dropship_auto.health(db=db)
    warns = h.get("warnings") or []
    if not warns:
        return None
    return _alert(
        "dropship_health", "critical", "Automatic drop shipping will not run by itself",
        f"{len(warns)} thing{'s' if len(warns) != 1 else ''} to fix on the Drop ship page.", "/admin/dropship",
        [{"label": "", "text": w, "href": "/admin/dropship"} for w in warns],
    )


def _feed_stale(db: Session) -> Optional[dict]:
    """The distributor stock numbers come from a feed. When it stops, every listing keeps offering stale numbers."""
    r = db.execute(
        text(
            "select max(last_seen_at) as seen, extract(epoch from (now() - max(last_seen_at))) / 3600.0 as age_h "
            "from supplier_items where supplier = :s and active"
        ),
        {"s": SUPPLIER},
    ).first()
    if not r or r.age_h is None:
        return None
    limit = float(os.environ.get("FULFILL_FEED_MAX_HOURS", "48") or 48)
    age = float(r.age_h)
    if age < 24:
        return None
    level = "critical" if age >= limit else "warning"
    return _alert(
        "feed_stale", level, f"Distributor stock is {int(age)} hours old",
        "Listings are being sized from the last stock feed that came in. Check the Distributor data feed tab (the automatic stock sync). "
        f"Orders treat anything older than {int(limit)} hours as unknown and fall back to our own shelf.",
        "/admin/distributors/autodist",
    )


def _qty_push_failed(db: Session) -> Optional[dict]:
    rows = db.execute(
        text(
            "select store, ebay_item_id, last_error from ebay_qty_queue "
            "where status = 'failed' and done_at > now() - interval '3 days' order by done_at desc limit 40"
        )
    ).all()
    if not rows:
        return None
    items = [{"label": f"{r.store} {r.ebay_item_id}", "text": (r.last_error or "")[:200], "href": "/admin/ebay-listings"} for r in rows]
    n = len(rows)
    return _alert(
        "qty_push_failed", "warning", f"eBay refused {n} quantity update{'s' if n != 1 else ''} in the last 3 days",
        "Those listings may still show the old number on eBay, which is how an oversell happens. Look at the reason and fix or set them by hand.",
        "/admin/ebay-listings", items,
    )


def _kit_parts_low(db: Session) -> Optional[dict]:
    own_max = _int_setting(db, "alert_kit_own_max", 3)
    dist_max = _int_setting(db, "alert_kit_dist_max", 10)
    rows = db.execute(
        text(
            "select p.id, p.sku_display as sku, p.title, k.part_number, greatest(coalesce(k.quantity, 1), 1) as need, "
            "coalesce((select sum(greatest(0, coalesce(p2.quantity_on_hand, 0) - " + set_aside_sql("p2") + ") * greatest(coalesce(k2.quantity, 1), 1)) "
            "  from product_kit_parts k2 join products p2 on p2.id = k2.product_id "
            f"  where {same_part_sql('k', 'k2')} and p2.id <> p.id "
            "    and (select count(*) from product_kit_parts k3 where k3.product_id = p2.id) = 1), 0) as own_units, "
            "(si.id is not null and coalesce(si.active, false)) as linked, "
            "coalesce(si.qty_indiana, 0) as ind, coalesce(si.qty_nevada, 0) as nev "
            "from products p join product_kit_parts k on k.product_id = p.id "
            f"left join supplier_items si on si.id = k.supplier_item_id and si.supplier = '{SUPPLIER}' "
            "where p.id in (select product_id from product_kit_parts group by product_id having count(*) >= 2) "
            f"and (coalesce(p.is_published, false) or exists (select 1 from channel_listings cl where cl.product_id = p.id and {_ACTIVE_LISTING})) "
            "order by p.id, k.sort_order, k.id"
        )
    ).all()
    kits: dict[int, dict] = {}
    for r in rows:
        need = int(r.need)
        own_kits = int(r.own_units) // need
        dist_units = (int(r.ind) + int(r.nev)) if r.linked else 0
        dist_kits = dist_units // need
        if own_kits > own_max or dist_kits > dist_max:
            continue
        k = kits.setdefault(r.id, {"sku": r.sku, "title": r.title, "parts": [], "dead": False, "worst": 10**9})
        dead = own_kits == 0 and dist_kits == 0
        k["dead"] = k["dead"] or dead
        k["worst"] = min(k["worst"], own_kits)
        k["parts"].append(
            f"{r.part_number}: our shelf makes {own_kits} kit{'s' if own_kits != 1 else ''}, "
            + (f"the distributor has {dist_units} ({dist_kits} kit{'s' if dist_kits != 1 else ''}' worth)" if r.linked else "not matched to the distributor")
        )
    if not kits:
        return None
    ordered = sorted(kits.items(), key=lambda kv: (not kv[1]["sku"], (kv[1]["sku"] or "").lower(), kv[0]))  # by SKU
    items = [
        {"label": (v["sku"] or "") + (" · " + v["title"] if v["title"] else ""), "text": "; ".join(v["parts"])[:260], "href": f"/admin/products/{pid}"}
        for pid, v in ordered
    ]
    dead = sum(1 for _, v in ordered if v["dead"])
    n = len(ordered)
    return _alert(
        "kit_parts_low", "critical" if dead else "warning",
        f"{n} kit{'s' if n != 1 else ''} running out of a part"
        + (f" ({dead} cannot be made and the distributor has none)" if dead else ""),
        f"A part is down to {own_max} kit{'s' if own_max != 1 else ''} or fewer on our shelf and the distributor has {dist_max} or fewer kits' worth. "
        "Reorder the part before the kit's listings go to 0.",
        None, items,
    )


def _alternatives_low(db: Session) -> Optional[dict]:
    own_max = _int_setting(db, "alert_kit_own_max", 3)
    dist_max = _int_setting(db, "alert_kit_dist_max", 10)

    def in_play(x: str) -> str:
        """The product is listed or published, or is a piece of a kit that is."""
        return (
            f"(coalesce({x}.is_published, false) or exists (select 1 from channel_listings cl where cl.product_id = {x}.id and {_ACTIVE_LISTING}) "
            f"or exists (select 1 from product_kit_parts kx join product_kit_parts kk on {same_part_sql('kx', 'kk')} and kk.product_id <> {x}.id "
            "  join products kp on kp.id = kk.product_id "
            f"  where kx.product_id = {x}.id and (select count(*) from product_kit_parts z where z.product_id = kp.id) >= 2 "
            f"  and (coalesce(kp.is_published, false) or exists (select 1 from channel_listings c3 where c3.product_id = kp.id and {_ACTIVE_LISTING.replace('cl.', 'c3.')}))))"
        )

    rows = db.execute(
        text(
            "select pa.qty_ratio as ratio, "
            "a.id as a_id, a.sku_display as a_sku, a.title as a_title, a.custom_label_sku as a_label, "
            "greatest(0, coalesce(a.quantity_on_hand, 0) - " + set_aside_sql("a") + ") as a_shelf, "
            + dist_sql("a") + " as a_dist, coalesce(" + linked_sql("a") + ", false) as a_linked, "
            "b.id as b_id, b.sku_display as b_sku, b.title as b_title, b.custom_label_sku as b_label, "
            "greatest(0, coalesce(b.quantity_on_hand, 0) - " + set_aside_sql("b") + ") as b_shelf, "
            + dist_sql("b") + " as b_dist, coalesce(" + linked_sql("b") + ", false) as b_linked "
            "from part_alternatives pa join products a on a.id = pa.product_a join products b on b.id = pa.product_b "
            "where (select count(*) from product_kit_parts z where z.product_id = a.id) = 1 "
            "and (select count(*) from product_kit_parts z where z.product_id = b.id) = 1 "
            f"and ({in_play('a')} or {in_play('b')})"
        )
    ).all()

    def name(sku: Optional[str], label: Optional[str], title: Optional[str]) -> str:
        return (sku or "") + (f" ({label})" if label else "") + (f" · {title}" if title else "")

    found = []
    for r in rows:
        if not (r.a_linked or r.b_linked):
            continue  # neither side is matched to the distributor, so there is nothing to judge the distributor's stock by
        ratio = float(r.ratio or 1) or 1.0
        shelf = int(r.a_shelf) + int(int(r.b_shelf) / ratio)
        dist_a = int(r.a_dist) if r.a_linked else 0
        dist_b = int(r.b_dist) if r.b_linked else 0
        dist = dist_a + int(dist_b / ratio)
        if shelf > own_max or dist > dist_max:
            continue
        # the side to order: whichever the distributor has more of, counted in the same units
        options = []
        if r.a_linked:
            options.append((dist_a, "a"))
        if r.b_linked:
            options.append((int(dist_b / ratio), "b"))
        best = max(options)
        if best[0] <= 0:
            advice = "the distributor has none of either right now"
        else:
            pick = (r.a_sku, r.a_label) if best[1] == "a" else (r.b_sku, r.b_label)
            advice = f"order {name(pick[0], pick[1], None)}, the distributor has more of it"
        a_txt = f"{name(r.a_sku, r.a_label, None)}: shelf {int(r.a_shelf)}, distributor {dist_a if r.a_linked else 'not matched'}"
        b_txt = f"{name(r.b_sku, r.b_label, None)}: shelf {int(r.b_shelf)}, distributor {dist_b if r.b_linked else 'not matched'}"
        found.append(
            (
                shelf, dist,
                {
                    "label": name(r.a_sku, r.a_label, r.a_title) + "  ⇄  " + name(r.b_sku, r.b_label, r.b_title),
                    "text": f"{a_txt}; {b_txt}. Together: shelf {shelf}, distributor {dist}. {advice[0].upper()}{advice[1:]}.",
                    "href": f"/admin/products/{r.a_id if best[1] == 'a' else r.b_id}" if best[0] > 0 else "/admin/inventory?tab=alternatives",
                },
            )
        )
    if not found:
        return None
    found.sort(key=lambda t: (t[0], t[1], t[2]["label"]))  # the emptiest pools first
    n = len(found)
    return _alert(
        "alternatives_low", "notice",
        f"{n} part{'s' if n != 1 else ''} with an alternative running low",
        f"Together the part and its alternative are down to {own_max} or fewer on our shelf and {dist_max} or fewer at the distributor. "
        "One of them is about to run out: order the one the distributor still has.",
        "/admin/inventory?tab=alternatives", [t[2] for t in found],
    )


def _guard_rail_holds(db: Session) -> Optional[dict]:
    """Drop ship products where the distributor cannot fill a sale (empty, or too little left after the safety margin). Drop ship is
    paused for them: the listing sells from OUR shelf, or shows 0 when we have none either. It resumes by itself when the distributor restocks."""
    flagged = f"(p.dropship_ok or exists (select 1 from channel_listings c2 where c2.product_id = p.id and c2.dropship_ok and lower(coalesce(c2.status, '')) = 'active'))"
    rows = db.execute(
        text(
            f"select p.id, p.sku_display as sku, p.title, {dist_sql('p')} as raw, {available_sql('p')} as own, count(*) over () as n_all "
            f"from products p where {flagged} "
            f"and exists (select 1 from channel_listings cl where cl.product_id = p.id and {_ACTIVE_LISTING}) "
            f"and {dist_usable_sql('p')} <= 0 order by (({available_sql('p')}) > 0) desc, p.title limit 60"
        )
    ).all()
    if not rows:
        return None
    items = []
    for r in rows:
        why = f"the distributor shows {int(r.raw)}, below the safety line" if int(r.raw) > 0 else "the distributor is out"
        items.append(
            {
                "label": (r.sku or "") + (" · " + r.title if r.title else ""),
                "text": why + "; " + (f"drop ship paused, selling from our shelf ({int(r.own)})" if int(r.own) > 0 else "nothing on our shelf either, the listing is at 0"),
                "href": f"/admin/products/{r.id}",
            }
        )
    n = int(rows[0].n_all)
    return _alert(
        "guard_rail", "info", f"Drop ship is paused on {n} product{'s' if n != 1 else ''}: the distributor cannot fill a sale",
        "Those listings sell from our own shelf (or show 0 when we have none) and orders ship from us. They go back to the distributor by themselves when it restocks.",
        "/admin/dropship", items,
    )


# Each active eBay listing with the label saved for it (report, then eBay lookup) next to the label of the product it is linked to.
# has_copy is false when we hold nothing about that item number: then its label is unknown, not blank.
_LABEL_ROWS = """
    select x.*, count(*) over () as n_all from (
        select distinct on (cl.id) cl.id as listing_id, cl.store, regexp_replace(cast(cl.external_id as text), '[^0-9]', '', 'g') as item_id,
               p.id as pid, p.sku_display as sku, p.custom_label_sku as plabel,
               (lr.item_id is not null or la.item_id is not null) as has_copy,
               coalesce(nullif(btrim(lr.custom_label_sku), ''), nullif(btrim(la.custom_label_sku), '')) as llabel,
               coalesce(nullif(btrim(lr.title), ''), nullif(btrim(la.title), ''), nullif(btrim(lc.title), ''), p.title) as title
        from channel_listings cl
        join ebay_accounts a on lower(a.store) = lower(cl.store)
        join products p on p.id = cl.product_id
        left join ebay_report_rows lr on lr.item_id = regexp_replace(cast(cl.external_id as text), '[^0-9]', '', 'g')
        left join ebay_api_details la on la.item_id = regexp_replace(cast(cl.external_id as text), '[^0-9]', '', 'g')
        left join ebay_compat_items lc on lc.item_id = regexp_replace(cast(cl.external_id as text), '[^0-9]', '', 'g')
        where %s and regexp_replace(cast(cl.external_id as text), '[^0-9]', '', 'g') <> ''
        order by cl.id
    ) x where %%s order by x.store, x.sku nulls last, x.item_id limit 500
""" % _ACTIVE_LISTING


_DIFFERS = "x.llabel is not null and nullif(btrim(x.plabel), '') is not null and lower(x.llabel) <> lower(btrim(x.plabel))"
_BLANK = "x.has_copy and x.llabel is null"


def label_listing_ids(db: Session, blank: bool) -> list[int]:
    """Every listing a custom label message counts (no 500 cap), for the Listings page's matching filter."""
    sql = _LABEL_ROWS.replace(" limit 500", "") % (_BLANK if blank else _DIFFERS)
    return [r.listing_id for r in db.execute(text(sql)).all()]


def _label_differs(db: Session) -> Optional[dict]:
    rows = db.execute(text(_LABEL_ROWS % _DIFFERS)).all()
    if not rows:
        return None
    items = [
        {
            "label": (r.sku or "") + (" · " + r.title if r.title else ""),
            "text": f"eBay has {r.llabel}; the product has {r.plabel.strip()} (item {r.item_id}, {r.store})",
            "href": f"/admin/ebay-listings?q={r.item_id}&focus={r.item_id}",
        }
        for r in rows
    ]
    n = int(rows[0].n_all)
    return _alert(
        "label_differs", "warning",
        f"{n} eBay listing{'s' if n != 1 else ''} with a custom label that differs from {'their' if n != 1 else 'its'} product",
        "Orders still match by item number, but the next label push from the product page will overwrite the eBay label on every listing under that product. "
        "On eBay Listings, use Update eBay label if the product's label is the right one, or fix the product if eBay's is.",
        "/admin/ebay-listings?status=labeldiff", items,
    )


def _label_blank(db: Session) -> Optional[dict]:
    rows = db.execute(text(_LABEL_ROWS % _BLANK)).all()
    if not rows:
        return None
    items = [
        {
            "label": (r.sku or "") + (" · " + r.title if r.title else ""),
            "text": (f"no custom label on eBay; the product has {r.plabel.strip()}" if (r.plabel or "").strip() else "no custom label on eBay, and the product has none either")
            + f" (item {r.item_id}, {r.store})",
            "href": f"/admin/ebay-listings?q={r.item_id}&focus={r.item_id}",
        }
        for r in rows
    ]
    n = int(rows[0].n_all)
    return _alert(
        "label_blank", "notice",
        f"{n} active eBay listing{'s' if n != 1 else ''} without a custom label",
        "Their orders still match the product by item number, but the order lines and eBay's reports will show no label for them.",
        "/admin/ebay-listings?status=labelblank", items,
    )


def ended_in_stock_listing_ids(db: Session) -> list[int]:
    """Every ended listing the "ended but in stock" message counts, for the Listings page's matching filter."""
    return [i for r in _ended_in_stock_rows(db, None) for i in (r.listing_ids or [])]


def _ended_in_stock_rows(db: Session, limit: Optional[int]) -> list:
    def stock(si: str) -> str:
        return (
            f"(case when {si}.supplier = '{SUPPLIER}' then coalesce({si}.qty_indiana, 0) + coalesce({si}.qty_nevada, 0) "
            f"when {si}.supplier = '{RM_SUPPLIER}' then coalesce({si}.qty_other, 0) else 0 end)"
        )

    digits = "regexp_replace(cast(cl.external_id as text), '[^0-9]', '', 'g')"

    # Ended listings already brought back (an active listing of the same product, store and title): they do not count.
    rep = sorted(replaced_listing_ids(db))
    ended = (
        "from channel_listings cl join ebay_accounts a on lower(a.store) = lower(cl.store)"
        f" where cl.product_id = c.id and not coalesce(({_ACTIVE_LISTING}), false) and not (cl.id = any(cast(:rep as bigint[])))"
    )
    rows = db.execute(
        text(
            "with cand as ("
            " select p.id, p.sku_display as sku, p.title from products p"
            " where exists (select 1 from channel_listings cl join ebay_accounts a on lower(a.store) = lower(cl.store)"
            f"   where cl.product_id = p.id and not coalesce(({_ACTIVE_LISTING}), false) and not (cl.id = any(cast(:rep as bigint[]))))"
            "   and exists (select 1 from product_kit_parts z where z.product_id = p.id)"
            "), pl as ("
            " select k.product_id, greatest(coalesce(k.quantity, 1), 1) as need,"
            # A piece with no live distributor catalog item (a manual part, or one not matched) is not monitored at the distributor,
            # so it counts OUR shelf (parts set aside taken off), the same way the kit's own-shelf count does.
            "  (case when si.id is null then coalesce((select sum(greatest(0, coalesce(p2s.quantity_on_hand, 0) - " + set_aside_sql("p2s") + ") * greatest(coalesce(k2s.quantity, 1), 1))"
            "    from product_kit_parts k2s join products p2s on p2s.id = k2s.product_id"
            f"    where {same_part_sql('k', 'k2s')} and p2s.id <> k.product_id"
            "      and (select count(*) from product_kit_parts k3s where k3s.product_id = p2s.id) = 1), 0)"
            f"   else coalesce({stock('si')}, 0) end) as own,"
            "  (si.id is null) as shelf,"
            # the best approved alternative's distributor stock (straight 1-for-1 pairs between single-part products only)
            "  coalesce((select max(" + stock("sa") + ")"
            "    from product_kit_parts k2 join products p2 on p2.id = k2.product_id"
            "    join part_alternatives pa on (pa.product_a = p2.id or pa.product_b = p2.id)"
            "    join products p3 on p3.id = (case when pa.product_a = p2.id then pa.product_b else pa.product_a end)"
            "    join product_kit_parts k3 on k3.product_id = p3.id"
            f"    join supplier_items sa on sa.id = k3.supplier_item_id and sa.active and sa.supplier in ('{SUPPLIER}', '{RM_SUPPLIER}')"
            f"    where {same_part_sql('k', 'k2')} and p2.id <> k.product_id and p3.id <> k.product_id"
            "      and (select count(*) from product_kit_parts z where z.product_id = p2.id) = 1"
            "      and (select count(*) from product_kit_parts z where z.product_id = p3.id) = 1"
            "      and pa.qty_ratio = 1), 0) as alt"
            " from product_kit_parts k join cand on cand.id = k.product_id"
            f" left join supplier_items si on si.id = k.supplier_item_id and si.active and si.supplier in ('{SUPPLIER}', '{RM_SUPPLIER}')"
            ")"
            " select c.id, c.sku, c.title, count(*) as parts,"
            "  cast(min(floor(cast(pl.own + pl.alt as numeric) / pl.need)) as integer) as kits,"
            "  bool_or(pl.own < pl.need) as uses_alt,"
            "  bool_or(pl.shelf) as uses_shelf,"
            f"  (select string_agg(distinct {digits}, ', ') {ended}) as item_ids,"
            f"  (select array_agg(cl.id) {ended}) as listing_ids,"
            f"  (select min({digits}) {ended}) as first_item,"
            f"  (select string_agg(distinct cl.store, ', ') {ended}) as stores,"
            f"  (select count(*) from channel_listings cl where cl.product_id = c.id and {_ACTIVE_LISTING}) as live,"
            f"  (select count(*) {ended}) as ended_n,"
            f"  sum((select count(*) {ended})) over () as n_ended,"
            "  count(*) over () as n_all"
            " from cand c join pl on pl.product_id = c.id"
            " group by c.id, c.sku, c.title"
            " having min(floor(cast(pl.own + pl.alt as numeric) / pl.need)) >= 1"
            " order by c.sku nulls last, c.title, c.id limit :lim"
        ),
        {"rep": rep, "lim": limit},
    ).all()
    return rows


def _ended_in_stock(db: Session) -> Optional[dict]:
    rows = _ended_in_stock_rows(db, 500)
    if not rows:
        return None
    items = []
    for r in rows:
        what = f"kit of {r.parts}" if r.parts > 1 else "single part"
        ids = [v for v in (r.item_ids or "").split(", ") if v]
        ended_txt = ("item " + ", ".join(ids[:3]) + (f" and {len(ids) - 3} more" if len(ids) > 3 else "")) if ids else "none"
        items.append(
            {
                "label": (r.sku or "") + (" · " + r.title if r.title else ""),
                "text": f"{what}: {r.ended_n} ended listing{'s' if r.ended_n != 1 else ''}, the distributor can make {r.kits} ({'an alternative covers a part; ' if r.uses_alt else ''}{'our stock covers a part the distributor does not track; ' if r.uses_shelf else ''}{(str(r.live) + ' still live; ') if r.live else ''}ended: {ended_txt}, {r.stores})",
                # Opens eBay Listings searching the product's SKU (all its listings show), the ended ones highlighted and listed first.
                "href": f"/admin/ebay-listings?q={quote(r.sku, safe='')}&ended={quote(r.sku, safe='')}" if r.sku else (f"/admin/ebay-listings?q={r.first_item}&focus={r.first_item}" if r.first_item else "/admin/ebay-listings"),
            }
        )
    n = int(rows[0].n_all)  # products
    ln = int(rows[0].n_ended or 0)  # ended listings across all of those products: this is the count in the title
    return _alert(
        "ended_in_stock", "warning",
        f"{ln} ended eBay listing{'s' if ln != 1 else ''} not yet relisted that the distributor has in stock ({n} product{'s' if n != 1 else ''})",
        "The count is ended listings, listed under their products. These products have ended listings that have not been brought back (no active listing of the same product with the same title in that store), and the distributor shows enough of every part (or an approved alternative does; a part the distributor does not track, such as a manual part, counts our own stock instead). "
        "Worth relisting or reviving one. The count is the distributor's raw stock, before the safety margin.",
        "/admin/ebay-listings?status=relist", items,
    )


# A distributor catalog item's stock, whichever distributor it is.
_ITEM_STOCK = "coalesce({si}.qty_indiana, 0) + coalesce({si}.qty_nevada, 0) + coalesce({si}.qty_other, 0)"

# Catalog items in stock that no single product of ours points at (a kit that uses the item does not count as its product).
_NOT_A_PRODUCT_SQL = f"""
    select s.supplier, s.sku, s.name, {_ITEM_STOCK.format(si='s')} as stock, count(*) over () as n_all
    from supplier_items s
    where s.active and {_ITEM_STOCK.format(si='s')} > 0
      and not exists (select 1 from supplier_product_links l join products p on p.id = l.product_id
                      where l.supplier = s.supplier and l.supplier_sku = s.sku)
      and not exists (select 1 from product_kit_parts k where k.supplier_item_id = s.id
                      and (select count(*) from product_kit_parts z where z.product_id = k.product_id) = 1)
    order by s.supplier, s.sku limit 500
"""

# Products whose every part the distributor can supply, with no eBay listing at all (an ended one counts as a listing).
_NO_EBAY_SQL = f"""
    select p.id, p.sku_display as sku, p.title, count(*) over () as n_all
    from products p
    where exists (select 1 from product_kit_parts k where k.product_id = p.id)
      and not exists (select 1 from product_kit_parts k
                      left join supplier_items si on si.id = k.supplier_item_id and si.active
                      where k.product_id = p.id
                        and {_ITEM_STOCK.format(si='si')} < greatest(coalesce(k.quantity, 1), 1))
      and not exists (select 1 from channel_listings cl join ebay_accounts a on lower(a.store) = lower(cl.store)
                      where cl.product_id = p.id)
    order by p.sku_display nulls last, p.id limit 500
"""


def _not_on_website(db: Session) -> Optional[dict]:
    rows = db.execute(text(_NOT_A_PRODUCT_SQL)).all()
    if not rows:
        return None
    items = [
        {"label": f"{r.sku} · {r.name or ''}", "text": f"the distributor has {int(r.stock)}",
         "href": "/admin/distributors/autodist" if r.supplier == SUPPLIER else "/admin/distributors"}
        for r in rows
    ]
    n = int(rows[0].n_all)
    a = _alert(
        "not_on_website", "info", f"{n:,} part{'s' if n != 1 else ''} in stock at the distributor that {'are' if n != 1 else 'is'} not a website product",
        "Catalog parts the distributor has that no product of ours has been made from.", "/admin/distributors", items,
    )
    a["more"] = max(0, n - len(a["items"]))
    return a


def _no_ebay_listing(db: Session) -> Optional[dict]:
    rows = db.execute(text(_NO_EBAY_SQL)).all()
    if not rows:
        return None
    items = [
        {"label": (r.sku or "") + (" · " + r.title if r.title else ""), "text": "no eBay listing", "href": f"/admin/products/{r.id}"}
        for r in rows
    ]
    n = int(rows[0].n_all)
    a = _alert(
        "no_ebay_listing", "notice", f"{n:,} website product{'s' if n != 1 else ''} the distributor has in stock with no eBay listing",
        "The distributor has enough of every part, and the product has never been listed on eBay.", "/admin/products", items,
    )
    a["more"] = max(0, n - len(a["items"]))
    return a


CHECKS = (_urgent_orders, _dropship_problems, _dropship_health, _kit_parts_low, _alternatives_low, _feed_stale, _qty_push_failed, _label_differs, _label_blank, _ended_in_stock, _guard_rail_holds, _no_ebay_listing, _not_on_website)


_CACHE: dict = {"at": 0.0, "value": None}
CACHE_SECONDS = 30  # the Dashboard and the side-menu badges ask for the same list; run the checks once for both


def _compute(db: Session) -> dict:
    now = time.monotonic()
    if _CACHE["value"] is not None and now - _CACHE["at"] < CACHE_SECONDS:
        return _CACHE["value"]
    out: list[dict] = []
    failed: list[str] = []  # checks that could not run: the Dashboard says so, so "no messages" is never a silent failure
    for fn in CHECKS:
        try:
            a = fn(db)
            if a:
                out.append(a)
        except Exception as e:
            db.rollback()
            log.exception("dashboard check %s failed", fn.__name__)
            failed.append(f"{fn.__name__.lstrip('_')}: {(str(e).strip().splitlines() or [type(e).__name__])[0][:160]}")
    out.sort(key=lambda a: ORDER.get(a["level"], 9))
    value = {"alerts": out, "failed": failed}
    _CACHE["at"], _CACHE["value"] = now, value
    return value


@router.get("/alerts")
@needs(*READ)
def alerts(db: Session = Depends(get_db)):
    return _compute(db)


@router.get("/alert-counts")
@needs(*READ)
def alert_counts(db: Session = Depends(get_db)):
    """How many messages of each color the Dashboard has, for the badges on the side menu. Counts messages, not the items inside them."""
    got = _compute(db)
    counts = {lvl: 0 for lvl in ORDER}
    for a in got["alerts"]:
        counts[a["level"]] = counts.get(a["level"], 0) + 1
    return {**counts, "failed": len(got["failed"])}
